// Возврат замолчавших лидов: кому пора написать и в каком порядке. Чистая логика без БД и сети.
// Дизайн: docs/superpowers/specs/2026-12-27-lead-reactivation-design.md.

import type { ChatMessage, Lead, Reactivation, Stage } from "@/lib/types";

export const DAILY_LIMIT = 15;
/** Обращений к ИИ в день: пропуски тоже стоят квоты, поэтому предел больше числа черновиков. */
export const DAILY_AI_CALLS = 40;
export const SEND_GAP_SECONDS = 45;
/** Пауза между черновиками: ключ ИИ общий с ботом, не выбираем его поминутный лимит разом. */
export const DRAFT_GAP_MS = 5_000;
export const MAX_ATTEMPTS = 2;
export const ATTEMPT_GAP_DAYS = 7;
export const SILENCE_DAYS = 7;
export const WARM_SILENCE_DAYS = 3;
/** Через сколько дней снова смотреть на лида, которому ИИ не нашёл что написать. */
export const SKIP_RECHECK_DAYS = 14;

export const EXCLUDED_TAG_RE = /личн|партн|тест|не писать|спам/i;
/** Сумма с валютой: «30000$», «40000 сомон». */
export const PRICE_RE =
  /(?:[$€₹]|\b(?:usd|eur|inr)\b)\s*\d|\d[\d\s.,]*(?:[$€₹]|\s*(?:usd\b|eur\b|inr\b|долл|доллар|сомон|руб|рупи|сўм|so['ʻ’]?m\b|dollar))/i;
const DAY_MS = 86_400_000;

const STAGE_ORDER: Stage[] = [
  "new",
  "first_contact",
  "consult_scheduled",
  "consult_done",
  "estimate_sent",
  "awaiting_decision",
  "won",
];

/** Только то, что видел пациент или написал сам: без служебных пометок и недоставленных. */
export function realMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => !m.deliveryFailed && !(m.text.startsWith("— ") && m.text.endsWith(" —")));
}

export type Assessment =
  | { eligible: true; warmth: number; silentDays: number }
  | { eligible: false; why: string };

const no = (why: string): Assessment => ({ eligible: false, why });

/** records — прежние черновики и отправки этого лида. */
export function assessLead(lead: Lead, messages: ChatMessage[], records: Reactivation[], now: Date): Assessment {
  if (lead.stage === "won" || lead.stage === "declined") return no("лид закрыт");
  if (lead.reactivationOptOut) return no("отмечено «не писать»");
  if (lead.tags?.some((t) => EXCLUDED_TAG_RE.test(t))) return no("метка исключает рассылку");

  const chat = realMessages(messages);
  const lastPatient = [...chat].reverse().find((m) => m.from === "patient");
  // Без сообщения пациента у нас нет ни согласия на переписку, ни повода.
  if (!lastPatient) return no("пациент сам не писал");

  if (lead.callPlan && Date.parse(lead.nextTouch) > now.getTime()) return no("назначен звонок");

  const last = chat[chat.length - 1];
  const silentDays = Math.floor((now.getTime() - Date.parse(last.at)) / DAY_MS);
  const warmStage = lead.stage === "estimate_sent" || lead.stage === "awaiting_decision";
  if (silentDays < (warmStage ? WARM_SILENCE_DAYS : SILENCE_DAYS)) return no("переписка ещё свежая");

  const sent = records.filter((r) => r.sentAt);
  if (sent.filter((r) => r.sentAt! > lastPatient.at).length >= MAX_ATTEMPTS) {
    return no("две попытки без ответа");
  }
  if (sent.some((r) => now.getTime() - Date.parse(r.sentAt!) < ATTEMPT_GAP_DAYS * DAY_MS)) {
    return no("с прошлого сообщения не прошла неделя");
  }
  const handled = records.some(
    (r) =>
      r.basedOnMessageAt === last.at &&
      (r.status === "draft" ||
        r.status === "sending" ||
        (r.status === "skipped" && now.getTime() - Date.parse(r.createdAt) < SKIP_RECHECK_DAYS * DAY_MS))
  );
  if (handled) return no("уже разобран");

  const stageScore = warmStage ? 100 : lead.stage === "consult_scheduled" || lead.stage === "consult_done" ? 60 : 0;
  const hasDocuments = chat.some(
    (m) => m.from === "patient" && (m.media?.kind === "image" || m.text.startsWith("📄"))
  );
  const talk = Math.min(chat.filter((m) => m.from === "patient").length, 10) * 2;
  const warmth = stageScore + (hasDocuments ? 30 : 0) + talk - Math.min(silentDays, 90) / 10;

  return { eligible: true, warmth, silentDays };
}

export function reactivationStats(
  records: Reactivation[],
  leadsById: Map<string, Lead>
): { sent: number; replied: number; advanced: number } {
  const sent = records.filter((r) => r.sentAt);
  const people = (list: Reactivation[]) => new Set(list.map((r) => r.leadId)).size;
  const advanced = sent.filter((r) => {
    const stage = leadsById.get(r.leadId)?.stage;
    if (!stage || !r.stageAtSend) return false;
    return STAGE_ORDER.indexOf(stage) > STAGE_ORDER.indexOf(r.stageAtSend);
  });
  return { sent: people(sent), replied: people(sent.filter((r) => r.repliedAt)), advanced: people(advanced) };
}
