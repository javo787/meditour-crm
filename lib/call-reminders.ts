import { crmTimezone } from "@/lib/call-plan";
import { ensureAiBrief } from "@/lib/call-brief-service";
import { getLeadsWithDueCalls, markCallReminded } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { notifyCoordinator } from "@/lib/telegram-alerts";
import { endOfDayInZone } from "@/lib/touches";

const log = createLogger("call-reminders");

/** Сколько тем звонка за один прогон готовим заранее: бесплатный лимит запросов небольшой. */
export const MAX_BRIEFS_PER_RUN = 5;

export interface CallReminderResult {
  due: number;
  notified: number;
  briefsPrepared: number;
}

/**
 * Запускается вместе с ежедневной проверкой каденции. Для каждого лида, у которого пришёл срок звонка:
 * напоминает координатору в Telegram (один раз на каждую назначенную дату) и заранее готовит тему
 * звонка. Сбой одного лида не останавливает остальных; сбой Telegram не отмечается как «напомнили».
 */
export async function runCallReminders(now: Date = new Date()): Promise<CallReminderResult> {
  const cutoff = endOfDayInZone(now, crmTimezone());
  const leads = await getLeadsWithDueCalls(cutoff);
  const result: CallReminderResult = { due: leads.length, notified: 0, briefsPrepared: 0 };

  for (const lead of leads) {
    if (lead.callPlan?.remindedFor === lead.nextTouch) continue;
    try {
      const alert = await notifyCoordinator("call_due", { id: lead.id, name: lead.name, phone: lead.phone });
      if (alert.status === "sent") {
        await markCallReminded(lead.id, lead.nextTouch);
        result.notified++;
      }
    } catch (err) {
      log.warn("не удалось напомнить о звонке", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
    }
  }

  // Темы готовим только тем, чей срок пришёл, и не больше MAX_BRIEFS_PER_RUN новых за прогон. Первый же
  // отказ ИИ (скорее всего лимит) прекращает подготовку: остальные запросы тоже не пройдут и только
  // потратят квоту. Уже готовые темы ничего не стоят и в лимит не входят.
  for (const lead of leads) {
    if (result.briefsPrepared >= MAX_BRIEFS_PER_RUN) break;
    try {
      const brief = await ensureAiBrief(lead.id, { now });
      if (!brief) break;
      if (brief.generatedAt === now.toISOString()) result.briefsPrepared++;
    } catch (err) {
      log.warn("не удалось подготовить тему звонка", { leadId: lead.id, message: err instanceof Error ? err.message : String(err) });
      break;
    }
  }

  log.info("напоминания о звонках", { ...result });
  return result;
}
