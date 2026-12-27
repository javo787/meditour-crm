// Действия «Возврата»: подготовить черновики, отправить по нажатию человека, отписать, учесть ответ.
// Пациенту здесь уходит только то, что человек отправил сам (sendReactivation).

import { getCallWindowConfig, isInCallWindow } from "@/lib/call-window";
import { addMessage, getLead, getLeads, getMessages, markMessageDeliveryFailed, updateLead } from "@/lib/db";
import { sendWhatsAppText } from "@/lib/evolution";
import { withKeyLock } from "@/lib/keyed-lock";
import { createLogger } from "@/lib/logger";
import {
  assessLead,
  BATCH_SIZE,
  DAILY_AI_CALLS,
  DAILY_LIMIT,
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
} from "@/lib/reactivation-store";
import { notifyCoordinator, type AlertLead } from "@/lib/telegram-alerts";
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

export interface BatchResult {
  created: number;
  skipped: number;
  /** Больше вызывать не нужно: кандидаты или дневной лимит кончились, либо ИИ не отвечает. */
  done: boolean;
  error?: string;
}

/** Готовит черновики небольшой порцией, чтобы запрос не висел минутами и был виден ход работы. */
export async function generateBatch(now: Date = new Date()): Promise<BatchResult> {
  return withKeyLock("reactivation-generate", async () => {
    const records = await listReactivations();
    const used = usage(records, now);
    const room = Math.min(BATCH_SIZE, DAILY_LIMIT - used.drafts, DAILY_AI_CALLS - used.calls);
    if (room <= 0) {
      return { created: 0, skipped: 0, done: true, error: "На сегодня лимит черновиков исчерпан, продолжим завтра" };
    }

    const candidates = await findCandidates(await getLeads(), records, now);
    const result: BatchResult = { created: 0, skipped: 0, done: false };

    for (const { lead, chat, silentDays } of candidates.slice(0, room)) {
      const lastPatientAt = [...chat].reverse().find((m) => m.from === "patient")!.at;
      const attempt = records.filter((r) => r.leadId === lead.id && r.sentAt && r.sentAt > lastPatientAt).length + 1;
      try {
        const draft = await draftReactivation({ lead, messages: chat, silentDays, attempt, now });
        await insertReactivation({
          leadId: lead.id,
          status: draft.action === "write" ? "draft" : "skipped",
          createdAt: now.toISOString(),
          text: draft.action === "write" ? draft.text : "",
          ...(draft.action === "write" ? { language: draft.language } : {}),
          reason: draft.reason,
          basedOnMessageAt: chat[chat.length - 1].at,
        });
        if (draft.action === "write") result.created++;
        else result.skipped++;
      } catch (err) {
        log.error("черновик не подготовлен", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
        result.error = "ИИ сейчас не отвечает (возможно, кончился лимит). Попробуйте позже";
        break;
      }
    }

    result.done = Boolean(result.error) || candidates.length <= room;
    return result;
  });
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
  recent: Array<{ from: ChatMessage["from"]; text: string; at: string }>;
}

export interface Board {
  drafts: BoardDraft[];
  skipped: Array<{ leadId: string; name: string; reason: string }>;
  optedOut: Array<{ leadId: string; name: string }>;
  stats: { sent: number; replied: number; advanced: number };
  today: { drafts: number; sent: number; limit: number };
  /** Скольким ещё можно подготовить черновик. */
  waiting: number;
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

  return {
    drafts,
    skipped,
    optedOut: leads.filter((l) => l.reactivationOptOut).map((l) => ({ leadId: l.id, name: l.name })),
    stats: reactivationStats(records, byId),
    today: { drafts: used.drafts, sent: used.sent, limit: DAILY_LIMIT },
    waiting: (await findCandidates(leads, records, now)).length,
    window: { open: isInCallWindow(now, window), startHour: window.startHour, endHour: window.endHour },
  };
}
