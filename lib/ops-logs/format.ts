import type { LogEntry, LogSource } from "./types";

// Чистые помощники интерфейса «Журналов» — без React и без обращений к браузеру, чтобы их можно было тестировать.

// Названия нейтральные: страница настроек не должна выдавать, на чём построен продукт
// (то же правило, что в app/api/settings/status/route.ts).
export const SOURCE_FILTER_LABELS: Record<"all" | LogSource, string> = {
  all: "Все",
  app: "Приложение",
  gateway: "Канал связи",
  guard: "Сторож",
};

export const SOURCE_SHORT_LABELS: Record<LogSource, string> = {
  app: "прил.",
  gateway: "связь",
  guard: "сторож",
};

export const LEVEL_FILTER_LABELS: Record<"all" | "warn" | "error", string> = {
  all: "Все записи",
  warn: "Предупреждения и ошибки",
  error: "Только ошибки",
};

/** Текст для вставки в письмо или чат: старые сверху, время в UTC (однозначно при разборе). */
export function formatLogsForCopy(entries: LogEntry[]): string {
  return [...entries]
    .reverse()
    .map((entry) => {
      const head = `${entry.ts} [${entry.source}] [${entry.level.toUpperCase()}]`;
      return `${head} ${entry.message.replace(/\n/g, "\n    ")}`;
    })
    .join("\n");
}

/**
 * Склеивает страницы журнала (новые сверху) без повторов по id.
 * start — пришли более новые записи, end — более старые.
 */
export function mergeById(current: LogEntry[], incoming: LogEntry[], position: "start" | "end"): LogEntry[] {
  const known = new Set(current.map((entry) => entry.id));
  const fresh = incoming.filter((entry) => !known.has(entry.id));
  return position === "start" ? [...fresh, ...current] : [...current, ...fresh];
}

export type SourcesInfo = Record<LogSource, { lastAt: string | null }>;

/** Обновляет «последняя запись» по новым строкам, не обращаясь к серверу. */
export function mergeSources(current: SourcesInfo | null, incoming: LogEntry[]): SourcesInfo | null {
  if (!current) return current;
  const next: SourcesInfo = {
    app: { ...current.app },
    gateway: { ...current.gateway },
    guard: { ...current.guard },
  };
  for (const entry of incoming) {
    const last = next[entry.source].lastAt;
    if (!last || entry.ts > last) next[entry.source].lastAt = entry.ts;
  }
  return next;
}

/** Причина, по которой раздел закрыт для всех, — понятным языком (код приходит от сервера). */
export function closedReasonText(reason: string | null): string {
  switch (reason) {
    case "short":
      return "Пароль доступа к журналам слишком короткий: нужно не менее 10 символов. Задайте другой на сервере.";
    case "same":
      return "Пароль доступа к журналам совпадает с паролем входа в CRM. Задайте на сервере другой, иначе отдельный пароль ничего не защищает.";
    case "secret":
      return "На сервере не задан секретный ключ сессий, поэтому раздел закрыт.";
    default:
      return "Раздел не настроен: администратору нужно задать отдельный пароль доступа к журналам в настройках сервера.";
  }
}
