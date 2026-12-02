import { createHash } from "node:crypto";

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { createLogger } from "@/lib/logger";
import { sameSecret } from "@/lib/ops-logs/access";
import { makeLogId, parseLogTimestamp } from "@/lib/ops-logs/ids";
import { appendLogs, type NewLogEntry } from "@/lib/ops-logs/store";
import { LOG_LEVELS, RETENTION_DAYS } from "@/lib/ops-logs/types";

export const dynamic = "force-dynamic";

const log = createLogger("logs-ingest");

// Приём строк журнала с машины со шлюзом. Вне проверки входа в CRM (см. middleware.ts): машина
// не человек, у неё нет сессии. Вместо неё — общий секрет LOG_INGEST_SECRET в заголовке
// Authorization: Bearer. Секрет не задан или короче 16 символов — приём выключен.

const MIN_SECRET_LENGTH = 16;
const MAX_BODY_BYTES = 1_000_000;
const MAX_LINES = 1000;
const FUTURE_SKEW_MS = 10 * 60 * 1000;
const AUTH_WARN_EVERY_MS = 60_000;

const lineSchema = z.object({
  t: z.string().min(10).max(40),
  s: z.enum(["gateway", "guard"]),
  m: z.string().max(20_000),
  l: z.enum(LOG_LEVELS).optional(),
});

const envelopeSchema = z.object({
  host: z.string().max(64).optional(),
  lines: z.array(z.unknown()).max(MAX_LINES),
  dropped: z.number().int().min(0).max(100_000_000).optional(),
});

let lastAuthWarnAt = 0;

function reply(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function bearerMatches(header: string | null, secret: string): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? "");
  return !!match && sameSecret(match[1], secret);
}

// Из файла маршрута Next.js разрешает экспортировать только обработчики и настройки,
// поэтому вспомогательных экспортов «для тестов» здесь нет.
export async function POST(request: NextRequest) {
  const secret = process.env.LOG_INGEST_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return reply({ error: "disabled" }, 503);

  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    // Пишем не чаще раза в минуту: иначе чужие запросы забили бы сам журнал.
    if (Date.now() - lastAuthWarnAt > AUTH_WARN_EVERY_MS) {
      lastAuthWarnAt = Date.now();
      log.warn("приём журнала: запрос с неверным ключом отклонён");
    }
    return reply({ error: "unauthorized" }, 401);
  }

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return reply({ error: "too_large" }, 413);
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return reply({ error: "bad_request" }, 400);
  }
  if (raw.length > MAX_BODY_BYTES) return reply({ error: "too_large" }, 413);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return reply({ error: "bad_json" }, 400);
  }
  const envelope = envelopeSchema.safeParse(parsed);
  if (!envelope.success) return reply({ error: "bad_payload" }, 400);

  const { host, lines, dropped } = envelope.data;
  const now = Date.now();
  const oldest = now - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const entries: NewLogEntry[] = [];
  let rejected = 0;

  for (const item of lines) {
    const line = lineSchema.safeParse(item);
    const stamp = line.success ? parseLogTimestamp(line.data.t) : null;
    if (!line.success || !stamp) {
      rejected += 1;
      continue;
    }
    // Старше срока хранения база удалила бы сразу; из будущего (часы машины ушли вперёд) — ставим «сейчас».
    if (stamp.ms < oldest) {
      rejected += 1;
      continue;
    }
    const future = stamp.ms > now + FUTURE_SKEW_MS;
    const ms = future ? now : stamp.ms;
    const hash = createHash("sha1").update(`${host ?? ""}|${line.data.s}|${line.data.t}|${line.data.m}`).digest("hex");
    entries.push({
      id: makeLogId(ms, future ? 0 : stamp.subNs, hash.slice(0, 12)),
      ts: new Date(ms),
      source: line.data.s,
      level: line.data.l,
      msg: line.data.m,
      host,
    });
  }

  if (dropped && dropped > 0) {
    entries.push({
      id: makeLogId(now, 0, createHash("sha1").update(`${host ?? ""}|dropped|${now}`).digest("hex").slice(0, 12)),
      ts: new Date(now),
      source: "guard",
      level: "warn",
      msg: `Отправка журнала: из-за ограничений пропущено строк — ${dropped}`,
      host,
    });
  }

  try {
    const accepted = await appendLogs(entries);
    return reply({ ok: true, accepted, rejected });
  } catch (err) {
    log.error("приём журнала: не удалось записать в базу", { message: err instanceof Error ? err.message : String(err) });
    return reply({ error: "storage_failed" }, 500);
  }
}
