// Действия «Возврата»: подготовить черновики, отправить по нажатию человека, отписать, учесть ответ.
// Пациенту здесь уходит только то, что человек отправил сам (sendReactivation).

import { getCallWindowConfig, isInCallWindow } from "@/lib/call-window";
import { addMessage, getLead, getLeads, getMessages, markMessageDeliveryFailed, updateLead } from "@/lib/db";
import { sendWhatsAppText } from "@/lib/evolution";
import { withKeyLock } from "@/lib/keyed-lock";
import { createLogger } from "@/lib/logger";
import {
  assessLead,
  DAILY_AI_CALLS,
  DAILY_LIMIT,
  DRAFT_GAP_MS,
  reactivationStats,
  realMessages,
  SEND_GAP_SECONDS,
} from "@/lib/reactivation";
import { draftReactivation } from "@/lib/reactivation-draft";
import {
  claimDraft,
  getMessagesByLeadIds,
  insertReactivation,
  listReactivations,
  markReplied,
  markStale,
  patchReactivation,
  replaceDraft,
} from "@/lib/reactivation-store";
import { notifyCoordinator, type AlertLead } from "@/lib/telegram-alerts";
import { ensureTranscriptsForLead } from "@/lib/transcription";
import { messageTextForModel } from "@/lib/transcripts";
import type { ChatMessage, Lead, Reactivation, Stage } from "@/lib/types";

const log = createLogger("reactivation");

const DAY_MS = 86_400_000;

const isOpen = (lead: Lead) => lead.stage !== "won" && lead.stage !== "declined" && !lead.reactivationOptOut;

/** День по часовому поясу отправки: дневные лимиты обнуляются в полночь по Душанбе, а не по UTC. */
function localDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: getCallWindowConfig().timeZone }).format(new Date(iso));
}

function usage(records: Reactivation[], now: Date) {
  const today = localDay(now.toISOString());
  const made = records.filter((r) => localDay(r.createdAt) === today);
  return {
    drafts: made.filter((r) => r.status !== "skipped").length,
    calls: made.length,
    sent: records.filter((r) => r.sentAt && localDay(r.sentAt) === today).length,
  };
}

interface Candidate {
  lead: Lead;
  chat: ChatMessage[];
  warmth: number;
  silentDays: number;
}

async function findCandidates(leads: Lead[], records: Reactivation[], now: Date): Promise<Candidate[]> {
  const open = leads.filter(isOpen);
  const messages = await getMessagesByLeadIds(open.map((l) => l.id));
  const candidates: Candidate[] = [];
  for (const lead of open) {
    const all = messages.get(lead.id) ?? [];
    const result = assessLead(
      lead,
      all,
      records.filter((r) => r.leadId === lead.id),
      now
    );
    if (result.eligible) {
      candidates.push({ lead, chat: realMessages(all), warmth: result.warmth, silentDays: result.silentDays });
    }
  }
  return candidates.sort((a, b) => b.warmth - a.warmth);
}

export interface Generation {
  running: boolean;
  created: number;
  skipped: number;
  error?: string;
  /** День запуска по Душанбе: вчерашний итог на экране не показываем. */
  day: string;
}

const AI_DOWN = "ИИ сейчас не отвечает (возможно, кончился лимит). Попробуйте позже";

// Один процесс сервера, но страницы и маршруты Next могут получить разные копии модуля.
const store = globalThis as typeof globalThis & {
  reactivationGeneration?: Generation;
  reactivationRewrites?: Map<string, Rewrite>;
};

/** Идущее «Переписать» или то, почему текст не изменился. */
interface Rewrite {
  running: boolean;
  note?: string;
}

const rewrites = () => (store.reactivationRewrites ??= new Map<string, Rewrite>());

const newGeneration = (now: Date): Generation => ({
  running: true,
  created: 0,
  skipped: 0,
  day: localDay(now.toISOString()),
});

const patientMessages = (chat: ChatMessage[]) => chat.filter((m) => m.from === "patient");

/** Переписка с расшифрованными голосовыми: без этого ИИ не знает, что человек сказал. */
async function chatWithVoices(leadId: string): Promise<ChatMessage[]> {
  await ensureTranscriptsForLead(leadId, { limit: 10, concurrency: 1 });
  return realMessages(await getMessages(leadId));
}

/** Какая это по счёту попытка достучаться после последнего сообщения пациента. */
function attemptNumber(records: Reactivation[], leadId: string, chat: ChatMessage[]): number {
  const lastPatientAt = patientMessages(chat).at(-1)!.at;
  return records.filter((r) => r.leadId === leadId && r.sentAt && r.sentAt > lastPatientAt).length + 1;
}

/** Готовит черновики всем, кому пора, пока не кончится дневной лимит. Счётчики в job растут по ходу. */
export async function generateDrafts(now: Date = new Date(), job: Generation = newGeneration(now)): Promise<Generation> {
  return withKeyLock("reactivation-generate", async () => {
    const records = await listReactivations();
    const used = usage(records, now);
    let drafts = DAILY_LIMIT - used.drafts;
    let calls = DAILY_AI_CALLS - used.calls;
    if (drafts <= 0 || calls <= 0) {
      job.error = "На сегодня лимит черновиков исчерпан, продолжим завтра";
      return job;
    }

    for (const { lead, chat, silentDays } of await findCandidates(await getLeads(), records, now)) {
      if (drafts <= 0 || calls <= 0) break;
      if (job.created + job.skipped > 0) await new Promise((resolve) => setTimeout(resolve, DRAFT_GAP_MS));
      try {
        const heard = await chatWithVoices(lead.id);
        // Пока расшифровывали, пациент мог написать: тогда возвращать его уже не нужно.
        if (heard.at(-1)?.at !== chat[chat.length - 1].at) continue;
        const attempt = attemptNumber(records, lead.id, heard);
        const draft = await draftReactivation({ lead, messages: heard, silentDays, attempt, now });
        calls--;
        await insertReactivation({
          leadId: lead.id,
          status: draft.action === "write" ? "draft" : "skipped",
          createdAt: now.toISOString(),
          text: draft.action === "write" ? draft.text : "",
          ...(draft.action === "write" ? { language: draft.language } : {}),
          reason: draft.reason,
          basedOnMessageAt: chat[chat.length - 1].at,
        });
        if (draft.action === "write") {
          drafts--;
          job.created++;
        } else {
          job.skipped++;
        }
      } catch (err) {
        log.error("черновик не подготовлен", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
        job.error = AI_DOWN;
        break;
      }
    }
    return job;
  });
}

/** Запускает подготовку в фоне и сразу отвечает: запрос из браузера не должен ждать минутами. */
export function startGeneration(now: Date = new Date()): Generation {
  const current = store.reactivationGeneration;
  if (current?.running) return { ...current };
  const job = newGeneration(now);
  store.reactivationGeneration = job;
  void generateDrafts(now, job)
    .catch((err) => {
      log.error("подготовка черновиков прервалась", { message: err instanceof Error ? err.message : String(err) });
      job.error = "Не получилось подготовить черновики. Попробуйте ещё раз";
    })
    .finally(() => {
      job.running = false;
    });
  return { ...job };
}

export type SendResult = { ok: true } | { ok: false; status: number; error: string };

const refuse = (status: number, error: string): SendResult => ({ ok: false, status, error });

export async function sendReactivation(
  id: string,
  input: { text: string; aiContinues: boolean },
  now: Date = new Date()
): Promise<SendResult> {
  // Одна очередь на все отправки: иначе два нажатия разом обошли бы паузу и дневной лимит.
  return withKeyLock("reactivation-send", async () => {
    const records = await listReactivations();
    const record = records.find((r) => r.id === id);
    if (!record) return refuse(404, "Черновик не найден");
    if (record.status !== "draft") return refuse(409, "Это сообщение уже отправлено или устарело");
    const lead = await getLead(record.leadId);
    if (!lead) return refuse(404, "Лид не найден");
    if (!isOpen(lead)) return refuse(409, "Лид закрыт или отмечен «не писать»");

    const window = getCallWindowConfig();
    if (!isInCallWindow(now, window)) {
      return refuse(409, `Отправка с ${window.startHour}:00 до ${window.endHour}:00 по Душанбе`);
    }
    if (usage(records, now).sent >= DAILY_LIMIT) return refuse(429, `На сегодня отправлено ${DAILY_LIMIT}, хватит`);
    const lastSent = Math.max(0, ...records.map((r) => (r.sentAt ? Date.parse(r.sentAt) : 0)));
    const wait = Math.ceil(SEND_GAP_SECONDS - (now.getTime() - lastSent) / 1000);
    if (wait > 0) return refuse(429, `Подождите ${wait} с: сообщения не должны идти подряд`);

    const chat = realMessages(await getMessages(lead.id));
    if (chat[chat.length - 1]?.at !== record.basedOnMessageAt) {
      await markStale(id);
      return refuse(409, "В переписке появилось новое сообщение, черновик устарел");
    }
    const text = input.text.trim();
    if (!text) return refuse(400, "Пустое сообщение");
    if (!(await claimDraft(id))) return refuse(409, "Это сообщение уже отправляется");

    let messageId: string | undefined;
    try {
      // Сначала в историю, потом в WhatsApp: так эхо из вебхука не станет вторым сообщением.
      messageId = (await addMessage(lead.id, "ai", text)).id;
      await sendWhatsAppText(lead.phone, text);
    } catch (err) {
      log.error("не удалось отправить", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
      if (messageId) await markMessageDeliveryFailed(messageId).catch(() => undefined);
      await patchReactivation(id, { status: "draft" });
      return refuse(502, "Не доставлено в WhatsApp, черновик остался. Проверьте подключение");
    }

    await patchReactivation(id, {
      status: "sent",
      sentAt: now.toISOString(),
      text,
      stageAtSend: lead.stage,
      aiContinues: input.aiContinues,
    });
    if (Boolean(lead.aiPaused) === input.aiContinues) {
      await updateLead(lead.id, { aiPaused: !input.aiContinues });
      await addMessage(
        lead.id,
        "coordinator",
        input.aiContinues ? "— ИИ снова ведёт диалог —" : "— ИИ поставлен на паузу координатором —"
      );
    }
    log.info("отправлено после одобрения", { leadId: lead.id });
    return { ok: true };
  });
}

/** «Переписать»: новый вариант того же черновика. Отвечает сразу, ИИ работает в фоне. */
export async function startRewrite(id: string, now: Date = new Date()): Promise<SendResult> {
  const records = await listReactivations();
  const record = records.find((r) => r.id === id);
  if (!record || record.status !== "draft") return refuse(409, "Это сообщение уже отправлено или устарело");
  const lead = await getLead(record.leadId);
  if (!lead || !isOpen(lead)) return refuse(409, "Лид закрыт или отмечен «не писать»");
  const chat = realMessages(await getMessages(lead.id));
  const last = chat[chat.length - 1];
  if (!last || last.at !== record.basedOnMessageAt) {
    await markStale(id);
    return refuse(409, "В переписке появилось новое сообщение, черновик устарел");
  }

  // Отмечаем после проверок и без await до запуска: двойное нажатие не запустит ИИ дважды,
  // а сбой базы выше не оставит вечное «Переписываю…».
  if (rewrites().get(id)?.running) return { ok: true };
  const job: Rewrite = { running: true };
  rewrites().set(id, job);

  void chatWithVoices(lead.id)
    .then((heard) =>
      draftReactivation({
        lead,
        messages: heard,
        silentDays: Math.floor((now.getTime() - Date.parse(last.at)) / DAY_MS),
        attempt: attemptNumber(records, lead.id, heard),
        now,
        previous: record.text,
      })
    )
    .then(async (draft) => {
      if (draft.action !== "write") job.note = `ИИ советует не писать: ${draft.reason}`;
      else await replaceDraft(id, { text: draft.text, reason: draft.reason, language: draft.language });
    })
    .catch((err) => {
      log.error("не удалось переписать", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
      job.note = AI_DOWN;
    })
    .finally(() => {
      job.running = false;
    });
  return { ok: true };
}

/** «Не писать»: лид больше не попадает в «Возврат». */
export async function dismissForever(leadId: string): Promise<void> {
  await updateLead(leadId, { reactivationOptOut: true });
  const drafts = (await listReactivations()).filter((r) => r.leadId === leadId && r.status === "draft");
  for (const record of drafts) await markStale(record.id);
}

export async function restoreLead(leadId: string): Promise<void> {
  await updateLead(leadId, { reactivationOptOut: false });
}

export async function handlePatientReply(lead: AlertLead, now: Date = new Date()): Promise<void> {
  if (await markReplied(lead.id, now.toISOString())) {
    await notifyCoordinator("reactivation_reply", { id: lead.id, name: lead.name, phone: lead.phone });
  }
}

export interface BoardDraft {
  id: string;
  leadId: string;
  name: string;
  stage: Stage;
  silentDays: number;
  text: string;
  reason: string;
  aiContinues: boolean;
  /** ИИ сейчас переписывает этот черновик. */
  rewriting: boolean;
  /** Почему «Переписать» не изменило текст. */
  note?: string;
  recent: Array<{ from: ChatMessage["from"]; text: string; at: string }>;
}

export interface Board {
  drafts: BoardDraft[];
  skipped: Array<{ leadId: string; name: string; reason: string }>;
  optedOut: Array<{ leadId: string; name: string }>;
  stats: { sent: number; replied: number; advanced: number };
  today: { drafts: number; sent: number; limit: number };
  /** Скольким ещё можно подготовить черновик (во время подготовки не считаем). */
  waiting: number;
  /** Сегодняшняя подготовка черновиков: идёт или чем кончилась. */
  generation: Generation | null;
  window: { open: boolean; startHour: number; endHour: number };
}

export async function getBoard(now: Date = new Date()): Promise<Board> {
  const [records, leads] = await Promise.all([listReactivations(), getLeads()]);
  const byId = new Map(leads.map((l) => [l.id, l]));
  const pending = records.filter((r) => r.status === "draft");
  const messages = await getMessagesByLeadIds(pending.map((r) => r.leadId));

  const drafts: BoardDraft[] = [];
  for (const record of pending) {
    const lead = byId.get(record.leadId);
    const chat = realMessages(messages.get(record.leadId) ?? []);
    const last = chat[chat.length - 1];
    if (!lead || !isOpen(lead) || last?.at !== record.basedOnMessageAt) {
      await markStale(record.id);
      continue;
    }
    drafts.push({
      id: record.id,
      leadId: lead.id,
      name: lead.name,
      stage: lead.stage,
      silentDays: Math.floor((now.getTime() - Date.parse(last.at)) / DAY_MS),
      text: record.text,
      reason: record.reason,
      aiContinues: !lead.aiPaused,
      rewriting: Boolean(rewrites().get(record.id)?.running),
      note: rewrites().get(record.id)?.note,
      recent: chat.slice(-3).map((m) => ({ from: m.from, text: messageTextForModel(m), at: m.at })),
    });
  }

  const today = localDay(now.toISOString());
  const skipped = records
    .filter((r) => r.status === "skipped" && localDay(r.createdAt) === today)
    .flatMap((r) => {
      const lead = byId.get(r.leadId);
      return lead && isOpen(lead) ? [{ leadId: lead.id, name: lead.name, reason: r.reason }] : [];
    });
  const window = getCallWindowConfig();
  const used = usage(records, now);
  const job = store.reactivationGeneration;
  const generation = job && job.day === today ? { ...job } : null;

  return {
    drafts,
    skipped,
    optedOut: leads.filter((l) => l.reactivationOptOut).map((l) => ({ leadId: l.id, name: l.name })),
    stats: reactivationStats(records, byId),
    today: { drafts: used.drafts, sent: used.sent, limit: DAILY_LIMIT },
    // Пока идёт подготовка, экран обновляется каждые несколько секунд: переписки всех лидов зря не читаем.
    waiting: generation?.running ? 0 : (await findCandidates(leads, records, now)).length,
    generation,
    window: { open: isInCallWindow(now, window), startHour: window.startHour, endHour: window.endHour },
  };
}
