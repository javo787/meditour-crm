import { addMessage, getMessages, updateLead } from "@/lib/db";
import { sendWhatsAppText } from "@/lib/evolution";
import { createLogger } from "@/lib/logger";
import { notifyCoordinator } from "@/lib/telegram-alerts";
import type { Lead } from "@/lib/types";

const log = createLogger("follow-up");

// Каденция из «Медитур — Гид для координатора» (слайд 13: День 0/1/2–3/5–7/
// 10–14), адаптирована под автоматическую отправку в WhatsApp вместо звонков
// координатора. Сообщение «дня 0» при переводе лида в «Смета отправлена» убрано:
// оно уходило по-русски и утверждало, что документы отправлены. Остальные шаги —
// по крону (см. app/api/cron/follow-up/route.ts; планировщик не настроен), и только
// пока последним писал не пациент. Замолчавших возвращает экран «Возврат», где
// каждое сообщение проверяет человек.

const STEPS: { step: number; afterDays: number; text: string | null }[] = [
  {
    step: 1,
    afterDays: 1,
    text:
      "Здравствуйте! Написал(а) вчера по плану лечения — удобно обсудить сейчас, или подскажете, когда созвониться?",
  },
  {
    step: 2,
    afterDays: 2,
    text: "Добрый день! Остались вопросы по плану лечения или срокам? Готов(а) подробно рассказать",
  },
  {
    step: 3,
    afterDays: 5,
    text:
      "Что беспокоит больше всего: сама операция, стоимость, сроки или оформление документов? Так смогу помочь конкретно с этим",
  },
  { step: 4, afterDays: 10, text: null }, // эскалация — пациенту ничего не шлём
];

// Самый поздний шаг каденции, который что-то пишет пациенту (шаг-эскалация текста не имеет).
const LAST_MESSAGE_STEP = Math.max(...STEPS.filter((s) => s.text !== null).map((s) => s.step));

function daysSince(iso: string): number {
  return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
}

export type FollowUpResult = "sent" | "escalated" | "skipped";

// Проверяет одного лида и, если пора, шлёт следующий шаг каденции.
export async function runFollowUpCheck(lead: Lead): Promise<FollowUpResult> {
  if (lead.aiPaused) return "skipped";
  if (lead.stage !== "estimate_sent" && lead.stage !== "awaiting_decision") {
    return "skipped";
  }
  if (!lead.estimateSentAt) return "skipped";

  const messages = await getMessages(lead.id);
  const last = messages[messages.length - 1];
  if (last && last.from === "patient") return "skipped"; // ждём обычный диалог, не каденцию

  const anchor = last?.at ?? lead.estimateSentAt;
  const days = daysSince(anchor);
  // Когда у лида есть задача «позвонить» (см. lib/call-plan.ts), с пациентом говорит координатор:
  // автоматические сообщения «остались вопросы?» после звонка выглядели бы нелепо. Пропускаем их,
  // но эскалацию через 10 дней тишины оставляем как страховку.
  const doneStep = lead.callPlan ? Math.max(lead.followUpStep ?? 0, LAST_MESSAGE_STEP) : lead.followUpStep ?? 0;
  const next = STEPS.find((s) => s.step > doneStep && days >= s.afterDays);
  if (!next) return "skipped";

  if (next.text === null) {
    await updateLead(lead.id, { aiPaused: true, followUpStep: next.step });
    await addMessage(
      lead.id,
      "coordinator",
      "— Автоматическая эскалация: нет ответа 10+ дней после отправки сметы. ИИ поставлен на паузу, нужен координатор. —"
    );
    log.info("эскалация по каденции", { leadId: lead.id, days });
    void notifyCoordinator("escalation", { id: lead.id, name: lead.name, phone: lead.phone });
    return "escalated";
  }

  try {
    await sendWhatsAppText(lead.phone, next.text);
    await addMessage(lead.id, "ai", next.text);
    await updateLead(lead.id, { followUpStep: next.step });
    log.info("шаг каденции отправлен", { leadId: lead.id, step: next.step, days });
    return "sent";
  } catch (err) {
    log.error("не удалось отправить шаг каденции", {
      leadId: lead.id,
      step: next.step,
      message: err instanceof Error ? err.message : String(err),
    });
    return "skipped";
  }
}
