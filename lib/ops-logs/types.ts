// Общие типы и константы раздела «Журналы» (Настройки → Журналы).
//
// Идея раздела: администратор видит в одной ленте то, что пишет приложение
// (его вывод в консоль, то, что обычно смотрят в панели хостинга), и то, что
// присылает машина со шлюзом WhatsApp (журнал контейнера, события сторожа).
// Всё лежит в одной коллекции MongoDB с автоматическим удалением через 3 суток.

export const LOG_SOURCES = ["app", "gateway", "guard"] as const;
/** app — вывод самого приложения; gateway — контейнер шлюза на машине; guard — сторож и события машины. */
export type LogSource = (typeof LOG_SOURCES)[number];

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** Сколько суток живут записи (TTL-индекс в базе). */
export const RETENTION_DAYS = 3;

/**
 * Страховка по объёму: бесплатная база общая с лидами и перепиской. Если за
 * сутки-двое набралось больше записей, лишние самые старые удаляются раньше срока.
 * Запись ≈ 0,3–0,6 КБ, так что весь журнал укладывается примерно в 20–30 МБ.
 */
export const MAX_DOCS_PER_SOURCE: Record<LogSource, number> = {
  app: 30_000,
  gateway: 30_000,
  guard: 3_000,
};

/** Запись так, как её видит интерфейс. */
export interface LogEntry {
  id: string;
  ts: string;
  source: LogSource;
  level: LogLevel;
  message: string;
}

export function isLogSource(value: unknown): value is LogSource {
  return typeof value === "string" && (LOG_SOURCES as readonly string[]).includes(value);
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}
