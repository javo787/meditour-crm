import { DEFAULT_CRM_TIMEZONE, endOfDayInZone, isActiveLead } from "@/lib/touches";
import type { CallLog, CallOutcome, CallPlan, CallPurpose, Lead, Stage } from "@/lib/types";

// Звонок координатора после того, как пациенту отправлен ответ индийской клиники («Смета отправлена»).
// Чистая логика без БД и сети: какой звонок планируется, что значит каждый исход и что от него
// меняется у лида. Покрыто lib/call-plan.test.ts.

/** Через сколько дней после ответа клиники первый звонок. */
export const FIRST_CALL_AFTER_DAYS = 1;

/** После скольких недозвонов подряд советуем написать в WhatsApp. */
export const MAX_NO_ANSWER_ATTEMPTS = 3;

export interface OutcomeInfo {
  id: CallOutcome;
  label: string;
  hint: string;
}

export const CALL_OUTCOMES: OutcomeInfo[] = [
  { id: "ready", label: "Готов ехать", hint: "Подтвердил, что хочет лечиться" },
  { id: "thinking", label: "Думает", hint: "Нужно время или решение семьи" },
  { id: "needs_info", label: "Нужны ответы", hint: "Есть вопросы, на которые надо вернуться с ответом" },
  { id: "callback", label: "Просит перезвонить", hint: "Сейчас неудобно говорить" },
  { id: "no_answer", label: "Не дозвонился", hint: "Не ответил или недоступен" },
  { id: "declined", label: "Отказ", hint: "Не будет лечиться через нас" },
];

export function outcomeLabel(outcome: CallOutcome): string {
  return CALL_OUTCOMES.find((o) => o.id === outcome)?.label ?? outcome;
}

/** Типичные возражения: отмечаются кнопками, чтобы потом по ним можно было считать и готовить следующий звонок. */
export const CALL_OBJECTIONS: Array<{ id: string; label: string }> = [
  { id: "price", label: "Дорого" },
  { id: "surgery_fear", label: "Страшно, операция" },
  { id: "family", label: "Решает семья" },
  { id: "timing", label: "Сроки" },
  { id: "visa_docs", label: "Виза и документы" },
  { id: "trust", label: "Доверие к клинике" },
  { id: "comparing", label: "Сравнивает варианты" },
];

export function objectionLabel(id: string): string {
  return CALL_OBJECTIONS.find((o) => o.id === id)?.label ?? id;
}

export function crmTimezone(env: NodeJS.ProcessEnv = process.env): string {
  return env.CRM_TIMEZONE || DEFAULT_CRM_TIMEZONE;
}

/** Конец дня «через N дней» по часовому поясу CRM: так же, как хранится nextTouch у остальных касаний. */
export function touchInDays(days: number, now: Date, timeZone: string = crmTimezone()): string {
  return endOfDayInZone(new Date(now.getTime() + days * 86_400_000), timeZone).toISOString();
}

export interface NextStep {
  /** Через сколько дней следующий звонок; null — звонить больше не нужно. */
  days: number | null;
  purpose: CallPurpose | null;
  note: string;
  /** Новый этап воронки, если исход его меняет. */
  stage?: Stage;
  /** Подсказка координатору (показывается в форме и после записи). */
  hint?: string;
}

/**
 * Следующий шаг по исходу. attempt — номер только что сделанной попытки в текущей серии
 * (растёт после недозвонов).
 */
export function suggestNextStep(outcome: CallOutcome, attempt = 1): NextStep {
  switch (outcome) {
    case "ready":
      return {
        days: 1,
        purpose: "followup",
        note: "Паспорт (и сопровождающего) и данные для приглашения от клиники",
        hint: "Когда пациент подтвердит всё окончательно, переведите лид в «Выиграно».",
      };
    case "thinking":
      return { days: 3, purpose: "followup", note: "Узнать решение пациента", stage: "awaiting_decision" };
    case "needs_info":
      return {
        days: 1,
        purpose: "followup",
        note: "Вернуться с ответами на вопросы пациента",
        stage: "awaiting_decision",
      };
    case "callback":
      return { days: 1, purpose: "callback", note: "Перезвонить в удобное для пациента время" };
    case "no_answer": {
      const next = attempt + 1;
      if (attempt >= MAX_NO_ANSWER_ATTEMPTS) {
        return {
          days: 3,
          purpose: "retry",
          note: "Написать в WhatsApp и позвонить ещё раз",
          hint: `Не дозвонились ${attempt} раза подряд: напишите пациенту в WhatsApp. Если и там тишина, уберите его из касаний.`,
        };
      }
      return {
        days: attempt,
        purpose: "retry",
        note: `Повторный звонок (попытка ${next} из ${MAX_NO_ANSWER_ATTEMPTS}), в другое время дня`,
      };
    }
    case "declined":
      return { days: null, purpose: null, note: "" };
  }
}

/** Первый звонок после ответа клиники: план и срок. */
export function planAfterEstimate(now: Date, timeZone?: string): { plan: CallPlan; nextTouch: string } {
  return {
    plan: {
      purpose: "after_estimate",
      attempt: 1,
      note: "Убедиться, что пациент получил и понял ответ клиники, и договориться о следующем шаге",
      createdAt: now.toISOString(),
    },
    nextTouch: touchInDays(FIRST_CALL_AFTER_DAYS, now, timeZone),
  };
}

export interface CallResultInput {
  outcome: CallOutcome;
  summary?: string;
  objections?: string[];
  /** Дата следующего касания, выбранная координатором (иначе берётся рекомендация по исходу). */
  nextTouch?: string;
  declinedReason?: string;
}

export interface CallResultEffects {
  log: Omit<CallLog, "id" | "leadId">;
  leadPatch: {
    stage?: Stage;
    nextTouch?: string;
    noResponse?: boolean;
    declinedReason?: string;
  };
  /** Новый план; null — звонить больше не нужно (отказ). */
  plan: CallPlan | null;
  /** Что показать координатору после записи. */
  next: { note: string; hint?: string; nextTouch?: string };
}

function cleanObjections(list: string[] | undefined): string[] {
  const known = new Set(CALL_OBJECTIONS.map((o) => o.id));
  return Array.from(new Set((list ?? []).filter((id) => known.has(id))));
}

/**
 * Что меняется у лида после записи итога звонка. Явная дата координатора главнее рекомендации;
 * этап двигаем только вперёд из «Смета отправлена» и никогда не трогаем закрытые лиды.
 */
export function applyCallResult(
  lead: Pick<Lead, "stage" | "callPlan">,
  input: CallResultInput,
  now: Date,
  timeZone?: string
): CallResultEffects {
  const attempt = lead.callPlan?.attempt ?? 1;
  const summary = (input.summary ?? "").trim();
  const objections = cleanObjections(input.objections);
  const step = suggestNextStep(input.outcome, attempt);
  const closed = lead.stage === "won" || lead.stage === "declined";

  if (input.outcome === "declined") {
    const reason = (input.declinedReason ?? "").trim() || summary.slice(0, 500);
    return {
      log: { at: now.toISOString(), attempt, outcome: "declined", summary, objections },
      leadPatch: { stage: "declined", ...(reason ? { declinedReason: reason } : {}) },
      plan: null,
      next: { note: "Лид закрыт как отказ" },
    };
  }

  const nextTouch = input.nextTouch ?? touchInDays(step.days ?? 1, now, timeZone);
  const stage = !closed && step.stage && lead.stage === "estimate_sent" ? step.stage : undefined;
  const plan: CallPlan = {
    purpose: step.purpose ?? "followup",
    attempt: input.outcome === "no_answer" ? attempt + 1 : 1,
    ...(step.note ? { note: step.note } : {}),
    createdAt: now.toISOString(),
  };

  return {
    log: {
      at: now.toISOString(),
      attempt,
      outcome: input.outcome,
      summary,
      objections,
      nextTouch,
      ...(step.note ? { nextNote: step.note } : {}),
    },
    // Назначенное вручную касание возвращает лид в работу, даже если он был «без ответа».
    leadPatch: { nextTouch, noResponse: false, ...(stage ? { stage } : {}) },
    plan,
    next: { note: step.note, hint: step.hint, nextTouch },
  };
}

/** Заголовок задачи для списка касаний и панели: зачем звоним. */
export function callPurposeLabel(plan: Pick<CallPlan, "purpose" | "attempt">): string {
  switch (plan.purpose) {
    case "after_estimate":
      return "Позвонить после ответа клиники";
    case "followup":
      return "Позвонить по итогам прошлого звонка";
    case "callback":
      return "Перезвонить по просьбе пациента";
    case "retry":
      return `Повторный звонок, попытка ${plan.attempt}`;
  }
}

/** Пора ли звонить: лид активен, есть план, срок касания сегодня или раньше. */
export function isCallDue(
  lead: Pick<Lead, "stage" | "noResponse" | "callPlan" | "nextTouch">,
  now: Date,
  timeZone: string = crmTimezone()
): boolean {
  if (!lead.callPlan || !isActiveLead(lead)) return false;
  return new Date(lead.nextTouch).getTime() <= endOfDayInZone(now, timeZone).getTime();
}

/** Можно ли предложить запланировать звонок вручную (лиды, которые были в «Смета отправлена» до этой функции). */
export function canStartCall(lead: Pick<Lead, "stage" | "callPlan" | "noResponse">): boolean {
  return !lead.callPlan && (lead.stage === "estimate_sent" || lead.stage === "awaiting_decision");
}

/** Ключ темы звонка: тема действует, пока не записан итог (тогда план, а с ним и ключ, новые). */
export function briefKey(plan: Pick<CallPlan, "createdAt">): string {
  return plan.createdAt;
}
