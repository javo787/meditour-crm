// Общее для кнопки «Исправить» в редакторе плана: какие предупреждения ИИ может попробовать исправить сам и
// как выглядит ответ. Без серверных зависимостей — файл читает и браузер.

// Остальным предупреждениям нужно решение человека: параметры плана (месяц проверки, «клиники проверены по
// сайтам», дата проверки рейсов), имя пациента (сверяется с карточкой лида), пустые разделы.
const AI_FIXABLE_CODES: ReadonlySet<string> = new Set([
  "clinic-doctor-mismatch",
  "doctor-not-in-letter",
  "letter-doctor-missing",
  "letter-issue",
  "price-unknown-clinic",
  "money-invented",
  "money-missing",
  "money-evidence",
  "contact-leak",
  "foreign-glyph",
  "sender-name",
  "long-cell",
  "patient-gender-mismatch",
]);

export function isAiFixable(warning: { code: string }): boolean {
  return AI_FIXABLE_CODES.has(warning.code);
}

/** Сколько предупреждений можно отправить на исправление за один раз. */
export const MAX_FIX_WARNINGS = 12;

export interface PlanFixChange {
  path: string;
  /** Человекочитаемо: «Клиника «Manipal» · врач». */
  label: string;
  before: string;
  after: string;
  /** Одно предложение от ИИ: что исправлено и почему. */
  reason: string;
}

export interface PlanFixUnresolved {
  message: string;
  reason: string;
}

export interface PlanFixOutcome {
  changes: PlanFixChange[];
  unresolved: PlanFixUnresolved[];
  /** Сколько из выбранных предупреждений после исправления исчезло и сколько осталось. */
  resolved: number;
  remaining: number;
}
