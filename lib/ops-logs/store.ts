import type { Collection, Filter } from "mongodb";

import { getDb } from "@/lib/mongodb";
import { isLogCursor } from "./ids";
import { inferLevel, redactLine } from "./redact";
import {
  LEVEL_RANK,
  LOG_LEVELS,
  LOG_SOURCES,
  MAX_DOCS_PER_SOURCE,
  RETENTION_DAYS,
  type LogEntry,
  type LogLevel,
  type LogSource,
} from "./types";

// Хранилище журнала: одна коллекция, записи сами удаляются через RETENTION_DAYS (TTL-индекс),
// а сверх того — не больше MAX_DOCS_PER_SOURCE на источник. Всё, что попадает в базу, проходит
// через redactLine (см. redact.ts).

export const LOGS_COLLECTION = "OpsLogs";

export interface LogDoc {
  _id: string;
  ts: Date;
  source: LogSource;
  level: LogLevel;
  msg: string;
  host?: string;
}

export interface NewLogEntry {
  id: string;
  ts: Date;
  source: LogSource;
  /** Не задан — определяется по тексту. */
  level?: LogLevel;
  msg: string;
  host?: string;
}

export interface LogQuery {
  source?: LogSource;
  /** Показывать этот уровень и выше. */
  minLevel?: LogLevel;
  /** Подстрока без учёта регистра. */
  q?: string;
  /** Только записи старше этой (страница «ещё»). */
  before?: string;
  /** Только записи новее этой (режим «следить»). */
  after?: string;
  limit?: number;
}

export interface LogPage {
  /** Новые сверху. */
  items: LogEntry[];
  /** Есть ли ещё более старые записи (для запроса с before). */
  hasMore: boolean;
  /** Новее курсора набралось больше limit: часть записей пропущена, список лучше загрузить заново. */
  truncated: boolean;
}

export type SourcesInfo = Record<LogSource, { lastAt: string | null }>;

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 100;
const QUERY_TIMEOUT_MS = 8000;
const PRUNE_EVERY_MS = 5 * 60 * 1000;

let indexesReady: Promise<void> | null = null;

async function ensureIndexes(col: Collection<LogDoc>): Promise<void> {
  const expireAfterSeconds = RETENTION_DAYS * 24 * 60 * 60;
  try {
    await col.createIndex({ ts: 1 }, { name: "ts_ttl", expireAfterSeconds });
  } catch (err) {
    // Срок хранения поменяли в коде: база не даёт переопределить индекс, пересоздаём.
    const code = (err as { code?: number }).code;
    if (code !== 85 && code !== 86) throw err;
    await col.dropIndex("ts_ttl");
    await col.createIndex({ ts: 1 }, { name: "ts_ttl", expireAfterSeconds });
  }
  await col.createIndex({ source: 1, _id: -1 }, { name: "source_id" });
}

async function collection(): Promise<Collection<LogDoc>> {
  const db = await getDb();
  const col = db.collection<LogDoc>(LOGS_COLLECTION);
  // Без TTL-индекса записи не удалялись бы никогда — поэтому не пишем, пока индекс не создан.
  if (!indexesReady) {
    indexesReady = ensureIndexes(col).catch((err) => {
      indexesReady = null;
      throw err;
    });
  }
  await indexesReady;
  return col;
}

/** Только для тестов. */
export function __resetStoreState(): void {
  indexesReady = null;
  lastPruneAt = 0;
  pruning = false;
}

/** Все ошибки вставки — «такой _id уже есть»? Тогда это повторная отправка тех же строк, не сбой. */
function onlyDuplicates(err: unknown): { inserted: number } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: number; writeErrors?: unknown; result?: { insertedCount?: number } };
  const list = Array.isArray(e.writeErrors) ? e.writeErrors : e.writeErrors ? [e.writeErrors] : [];
  const duplicates =
    list.length > 0 ? list.every((w) => (w as { code?: number }).code === 11000) : e.code === 11000;
  return duplicates ? { inserted: e.result?.insertedCount ?? 0 } : null;
}

let lastPruneAt = 0;
let pruning = false;

async function maybePrune(now = Date.now()): Promise<void> {
  if (pruning || now - lastPruneAt < PRUNE_EVERY_MS) return;
  pruning = true;
  lastPruneAt = now;
  try {
    await pruneLogs();
  } catch {
    // уборка — не критичная операция, TTL-индекс всё равно работает
  } finally {
    pruning = false;
  }
}

/** Записывает строки; возвращает, сколько новых записей добавлено (повторы по id не считаются). */
export async function appendLogs(entries: NewLogEntry[]): Promise<number> {
  const docs: LogDoc[] = [];
  for (const entry of entries) {
    const msg = redactLine(entry.msg);
    if (!msg.trim()) continue;
    docs.push({
      _id: entry.id,
      ts: entry.ts,
      source: entry.source,
      level: entry.level ?? inferLevel(msg),
      msg,
      ...(entry.host ? { host: entry.host.slice(0, 64) } : {}),
    });
  }
  if (docs.length === 0) return 0;

  const col = await collection();
  let inserted: number;
  try {
    inserted = (await col.insertMany(docs, { ordered: false })).insertedCount;
  } catch (err) {
    const duplicates = onlyDuplicates(err);
    if (!duplicates) throw err;
    inserted = duplicates.inserted;
  }
  void maybePrune();
  return inserted;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function queryLogs(query: LogQuery): Promise<LogPage> {
  const requested = Number.isFinite(query.limit) ? Math.trunc(query.limit as number) : DEFAULT_LIMIT;
  const limit = Math.min(Math.max(requested, 1), MAX_LIMIT);

  const filter: Filter<LogDoc> = {};
  if (query.source) filter.source = query.source;
  const minLevel = query.minLevel;
  if (minLevel && minLevel !== "debug") {
    filter.level = { $in: LOG_LEVELS.filter((level) => LEVEL_RANK[level] >= LEVEL_RANK[minLevel]) };
  }
  const text = query.q?.trim().slice(0, MAX_QUERY_LENGTH);
  if (text) filter.msg = { $regex: escapeRegex(text), $options: "i" };
  const forward = !isLogCursor(query.before) && isLogCursor(query.after);
  if (isLogCursor(query.before)) filter._id = { $lt: query.before };
  else if (forward) filter._id = { $gt: query.after as string };

  const col = await collection();
  const docs = await col
    .find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1)
    .maxTimeMS(QUERY_TIMEOUT_MS)
    .toArray();

  const extra = docs.length > limit;
  const items: LogEntry[] = docs.slice(0, limit).map((doc) => ({
    id: doc._id,
    ts: doc.ts.toISOString(),
    source: doc.source,
    level: doc.level,
    // Второй проход очистки: на случай, если правила стали строже, чем при записи.
    message: redactLine(doc.msg),
  }));
  return { items, hasMore: !forward && extra, truncated: forward && extra };
}

/** Время последней записи по каждому источнику — по нему видно, что машина на связи. */
export async function sourcesInfo(): Promise<SourcesInfo> {
  const col = await collection();
  const rows = await Promise.all(
    LOG_SOURCES.map(async (source) => {
      const [doc] = await col
        .find({ source }, { projection: { ts: 1 } })
        .sort({ _id: -1 })
        .limit(1)
        .toArray();
      return [source, { lastAt: doc ? doc.ts.toISOString() : null }] as const;
    }),
  );
  return Object.fromEntries(rows) as SourcesInfo;
}

/** Оставляет не больше MAX_DOCS_PER_SOURCE самых новых записей по каждому источнику. */
export async function pruneLogs(): Promise<number> {
  const col = await collection();
  let removed = 0;
  for (const source of LOG_SOURCES) {
    const [edge] = await col
      .find({ source }, { projection: { _id: 1 } })
      .sort({ _id: -1 })
      .skip(MAX_DOCS_PER_SOURCE[source])
      .limit(1)
      .toArray();
    if (edge) {
      removed += (await col.deleteMany({ source, _id: { $lte: edge._id } })).deletedCount;
    }
  }
  return removed;
}
