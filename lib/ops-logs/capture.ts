import { randomBytes } from "node:crypto";
import { format } from "node:util";

import { makeLogId } from "./ids";
import type { NewLogEntry } from "./store";
import type { LogLevel } from "./types";

// Перехват вывода приложения (console.log/info/warn/error/debug) в журнал.
//
// Зачем так, а не через API хостинга: ключ API хостинга даёт полный доступ ко всему аккаунту
// (в том числе к переменным окружения всех сервисов), и держать его в самом приложении не стоит.
// Приложение пишет в консоль всё, что нужно для разбора («вебхук → ИИ → ответ»), — здесь это же
// складывается в базу пачками, чтобы пережить «засыпание» сервиса и перезапуски.
//
// Ограничения (так задумано): в журнал не попадает то, что пишет не приложение (события
// платформы: деплой, сон, перезапуск); последние ~2 секунды перед аварийным выходом могут не
// успеть записаться.

export interface LogCapture {
  push(level: LogLevel, text: string): void;
  /** Записать накопленное сейчас (тесты, плановая остановка). */
  flush(): Promise<void>;
  pending(): number;
  stop(): void;
}

export interface CaptureOptions {
  write: (entries: NewLogEntry[]) => Promise<unknown>;
  flushIntervalMs?: number;
  /** Сколько строк держим в памяти, пока база недоступна; сверх лимита самые старые отбрасываются. */
  queueLimit?: number;
  batchSize?: number;
  now?: () => number;
}

export function createLogCapture(options: CaptureOptions): LogCapture {
  const flushIntervalMs = options.flushIntervalMs ?? 2000;
  const queueLimit = options.queueLimit ?? 2000;
  const batchSize = options.batchSize ?? 500;
  const now = options.now ?? Date.now;

  let queue: NewLogEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  let failures = 0;
  let overflow = 0;
  let counter = 0;
  let stopped = false;

  const backoff = () => Math.min(60_000, flushIntervalMs * 2 ** Math.min(failures, 5));

  function schedule(delay: number) {
    if (timer || stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, delay);
    timer.unref?.();
  }

  function trim() {
    if (queue.length > queueLimit) {
      const extra = queue.length - queueLimit;
      queue = queue.slice(extra);
      overflow += extra;
    }
  }

  function push(level: LogLevel, text: string) {
    if (stopped || !text.trim()) return;
    const ms = now();
    queue.push({
      id: makeLogId(ms, counter++, randomBytes(4).toString("hex")),
      ts: new Date(ms),
      source: "app",
      level,
      msg: text,
    });
    trim();
    schedule(failures ? backoff() : flushIntervalMs);
  }

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    const batch = queue.slice(0, batchSize);
    queue = queue.slice(batch.length);
    const reported = overflow;
    const entries = [...batch];
    if (reported > 0) {
      const ms = now();
      entries.unshift({
        id: makeLogId(ms, counter++, randomBytes(4).toString("hex")),
        ts: new Date(ms),
        source: "app",
        level: "warn",
        msg: `Журнал: пропущено строк — ${reported} (база была недоступна, очередь переполнилась)`,
      });
    }
    try {
      await options.write(entries);
      failures = 0;
      overflow -= reported;
    } catch {
      failures += 1;
      queue = batch.concat(queue);
      trim();
    } finally {
      flushing = false;
      if (queue.length > 0) schedule(failures ? backoff() : 0);
    }
  }

  return {
    push,
    flush,
    pending: () => queue.length,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

const GLOBAL_KEY = "__opsLogCapture";
type CaptureGlobal = typeof globalThis & { [GLOBAL_KEY]?: LogCapture };

const CONSOLE_LEVELS = { log: "info", info: "info", warn: "warn", error: "error", debug: "debug" } as const;

/**
 * Включено в боевом режиме при заданной базе. OPS_LOGS_CAPTURE=off выключает, =on включает
 * и вне боевого режима (локально по умолчанию не пишем, чтобы разработка не засоряла боевой журнал).
 */
export function captureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.OPS_LOGS_CAPTURE ?? "").trim().toLowerCase();
  if (["off", "0", "false"].includes(flag)) return false;
  if (!env.MONGODB_URI) return false;
  return env.NODE_ENV === "production" || ["on", "1", "true"].includes(flag);
}

/** Подменяет console.* так, что вывод идёт и в консоль (как раньше), и в журнал. Повторный вызов ничего не делает. */
export function installConsoleCapture(): LogCapture | null {
  const g = globalThis as CaptureGlobal;
  if (g[GLOBAL_KEY]) return g[GLOBAL_KEY] ?? null;
  if (!captureEnabled()) return null;

  const capture = createLogCapture({
    write: async (entries) => {
      const { appendLogs } = await import("./store");
      return appendLogs(entries);
    },
  });
  g[GLOBAL_KEY] = capture;

  for (const name of Object.keys(CONSOLE_LEVELS) as (keyof typeof CONSOLE_LEVELS)[]) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      original(...args);
      try {
        capture.push(CONSOLE_LEVELS[name], format(...args));
      } catch {
        // журнал не должен ломать само приложение
      }
    };
  }
  return capture;
}
