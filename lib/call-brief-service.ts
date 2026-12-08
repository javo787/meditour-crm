// Тема звонка: достаёт материал по пациенту, при необходимости один раз просит ИИ дополнить базовую
// тему и кэширует результат на время действия плана. Чистая логика — в lib/call-brief.ts.
import { isSystemNote } from "@/lib/chat-analysis";
import {
  BRIEF_RESPONSE_SCHEMA,
  BRIEF_SYSTEM_PROMPT,
  buildBaseBrief,
  buildBriefMaterial,
  parseBrief,
  type CallBrief,
} from "@/lib/call-brief";
import { briefKey } from "@/lib/call-plan";
import { getCallLogs, getDocuments, getLead, getMessages, getSavedCallBrief, saveCallBrief } from "@/lib/db";
import { generateWithFallback } from "@/lib/gemini";
import { createLogger, newRequestId } from "@/lib/logger";
import { buildConversationTranscript } from "@/lib/transcripts";
import type { CallLog, Lead } from "@/lib/types";

const log = createLogger("call-brief");

const MAX_ATTEMPTS = 2;
const HISTORY_MESSAGES = 30;
/** Принудительное обновление темы не чаще раза в это время: бесплатный лимит запросов небольшой. */
export const REGENERATE_COOLDOWN_MS = 60_000;

/** Базовая тема для текущего плана; без плана темы нет. */
export function baseBriefFor(lead: Lead, logs: CallLog[], now: Date = new Date()): CallBrief | null {
  if (!lead.callPlan) return null;
  return {
    ...buildBaseBrief({ plan: lead.callPlan, coordinatorName: lead.assignee, lastCall: logs[0] }, now),
    planKey: briefKey(lead.callPlan),
  };
}

/** Что показываем в карточке: сохранённая тема этого плана, а пока её нет, базовая. */
export async function getBriefForDisplay(lead: Lead, logs: CallLog[], now: Date = new Date()): Promise<CallBrief | null> {
  if (!lead.callPlan) return null;
  const saved = await getSavedCallBrief(lead.id).catch(() => null);
  if (saved && saved.planKey === briefKey(lead.callPlan)) return saved;
  return baseBriefFor(lead, logs, now);
}

// Один и тот же лид не просит тему у ИИ дважды одновременно: второй вызов получает результат первого.
const inflight = new Map<string, Promise<CallBrief | null>>();

/**
 * Тема от ИИ для текущего плана лида. Возвращает сохранённую, если она уже есть (force — обновить),
 * null — если ИИ не смог (лимит, сбой, непригодный ответ): тогда остаётся базовая тема.
 */
export function ensureAiBrief(leadId: string, options: { force?: boolean; now?: Date } = {}): Promise<CallBrief | null> {
  const running = inflight.get(leadId);
  if (running) return running;
  const promise = doEnsure(leadId, options).finally(() => inflight.delete(leadId));
  inflight.set(leadId, promise);
  return promise;
}

async function doEnsure(leadId: string, { force = false, now = new Date() }: { force?: boolean; now?: Date }): Promise<CallBrief | null> {
  const logger = log.child(newRequestId());
  const lead = await getLead(leadId);
  if (!lead?.callPlan) return null;
  const key = briefKey(lead.callPlan);

  const saved = await getSavedCallBrief(leadId);
  if (saved && saved.planKey === key && saved.source === "ai") {
    const age = now.getTime() - Date.parse(saved.generatedAt);
    if (!force || (Number.isFinite(age) && age < REGENERATE_COOLDOWN_MS)) return saved;
  }

  const [messages, documents, previousCalls] = await Promise.all([getMessages(leadId), getDocuments(leadId), getCallLogs(leadId, 3)]);
  const recent = messages.filter((m) => !isSystemNote(m.text)).slice(-HISTORY_MESSAGES);
  const daysSinceReply = lead.estimateSentAt
    ? Math.max(0, Math.floor((now.getTime() - Date.parse(lead.estimateSentAt)) / 86_400_000))
    : undefined;

  const material = buildBriefMaterial({
    today: now.toISOString().slice(0, 10),
    plan: lead.callPlan,
    stage: lead.stage,
    coordinatorName: lead.assignee,
    daysSinceReply: Number.isFinite(daysSinceReply) ? daysSinceReply : undefined,
    age: lead.anamnesis?.age,
    diagnosis: lead.diagnosis || undefined,
    homeLocation: lead.homeLocation,
    proceduresDone: lead.anamnesis?.proceduresDone,
    notes: lead.notes,
    documentTitles: documents.filter((d) => d.status === "done" && d.include && d.title).map((d) => d.title as string),
    previousCalls: [...previousCalls].reverse(),
    transcript: recent.length > 0 ? buildConversationTranscript(recent) : "",
  });
  const contents = [{ role: "user", parts: [{ text: material }] }];

  logger.info("тема звонка: запрос к ИИ", { leadId, purpose: lead.callPlan.purpose, messages: recent.length, force });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let reply: { text: string; model: string };
    try {
      reply = await generateWithFallback(contents, BRIEF_SYSTEM_PROMPT, logger, {
        generationConfig: {
          temperature: 0.4,
          responseMimeType: "application/json",
          responseSchema: BRIEF_RESPONSE_SCHEMA,
          maxOutputTokens: 2500,
        },
        keepGenerationConfig: true,
        // Короткий JSON на 2500 токенов: дольше минуты ждать нечего, базовая тема уже есть.
        timeoutMs: 60_000,
        deadlineMs: 120_000,
      });
    } catch (err) {
      // Лимит или сбой не мешают звонку: остаётся базовая тема. В журнал без текста ответа.
      logger.warn("тема звонка: ИИ недоступен", { leadId, message: err instanceof Error ? err.message : String(err) });
      return null;
    }

    const brief = parseBrief(reply.text, { model: reply.model, now, planKey: key });
    if (!brief) {
      logger.warn("тема звонка: ответ не разобран", { leadId, attempt, model: reply.model, replyLength: reply.text.length });
      continue;
    }
    await saveCallBrief(leadId, brief);
    logger.info("тема звонка: готово", { leadId, model: reply.model, topics: brief.topics.length });
    return brief;
  }
  return null;
}
