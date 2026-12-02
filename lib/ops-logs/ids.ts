// Идентификаторы записей журнала и разбор времени.
//
// _id — строка вида «<мс, 13 цифр><доли мс в нс, 6 цифр>-<hex>». Строки такого вида
// сортируются как время, поэтому по одному только _id получается и порядок «от старых
// к новым», и курсор для страниц («старше этой записи»), и стабильный порядок строк
// внутри одной миллисекунды. Хвост <hex> делает id уникальным; у строк с машины он
// считается от самой строки, так что повторная отправка той же строки не плодит дубли.

export function makeLogId(ms: number, subNs: number, suffix: string): string {
  const head = String(Math.trunc(ms)).padStart(13, "0");
  const tail = String(Math.trunc(subNs) % 1_000_000).padStart(6, "0");
  return `${head}${tail}-${suffix}`;
}

const CURSOR_PATTERN = /^\d{19}-[0-9a-f]{8,32}$/;

/** Курсор приходит от браузера — пропускаем только настоящие id. */
export function isLogCursor(value: unknown): value is string {
  return typeof value === "string" && CURSOR_PATTERN.test(value);
}

export interface ParsedTimestamp {
  /** Миллисекунды с начала эпохи (UTC). */
  ms: number;
  /** Доли миллисекунды в наносекундах, 0…999 999: нужны, чтобы строки одной миллисекунды не путались. */
  subNs: number;
}

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** RFC 3339 с наносекундами (как печатает `docker logs --timestamps`) и без них. Нет пояса — считаем UTC. */
export function parseLogTimestamp(value: string): ParsedTimestamp | null {
  const m = TIMESTAMP_PATTERN.exec(value.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;

  const base = Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59));
  // Date.UTC молча переносит «31 февраля» на март — такие даты считаем ошибкой.
  const check = new Date(base);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;

  const fraction = (m[7] ?? "").padEnd(9, "0");
  const ms = Number(fraction.slice(0, 3));
  const subNs = Number(fraction.slice(3, 9));

  let offsetMinutes = 0;
  const zone = m[8];
  if (zone && zone !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    const hh = Number(digits.slice(0, 2));
    const mm = Number(digits.slice(2, 4) || "0");
    if (hh > 23 || mm > 59) return null;
    offsetMinutes = (zone[0] === "-" ? -1 : 1) * (hh * 60 + mm);
  }
  return { ms: base + ms - offsetMinutes * 60_000, subNs };
}
