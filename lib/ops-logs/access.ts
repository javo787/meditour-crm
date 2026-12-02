import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Второй пароль — на раздел «Журналы». Он поверх обычного входа в CRM: сначала нужен вход
// (это проверяет middleware), потом отдельный пароль. После правильного пароля браузер получает
// подписанную httpOnly-куку на час. Подпись зависит и от пароля: смена LOGS_PASSWORD сразу
// отзывает все выданные доступы.

export const ACCESS_COOKIE = "ops_logs_access";
export const ACCESS_TTL_SEC = 60 * 60;
export const MIN_PASSWORD_LENGTH = 10;

export const MAX_FAILURES_PER_CLIENT = 5;
export const MAX_FAILURES_TOTAL = 25;
export const BLOCK_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 1000;

export type AccessRefusal = "missing" | "short" | "same" | "secret";
export type AccessConfig =
  | { ok: true; password: string; key: Buffer }
  | { ok: false; reason: AccessRefusal };

/** Сравнение в постоянное время (хэшируем, чтобы длины совпадали). */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/**
 * Раздел открыт только при безопасной настройке: пароль задан, не короче MIN_PASSWORD_LENGTH,
 * не совпадает с паролем входа (иначе второй пароль ничего не защищает) и есть ключ подписи сессий.
 */
export function getAccessConfig(env: NodeJS.ProcessEnv = process.env): AccessConfig {
  const password = env.LOGS_PASSWORD ?? "";
  if (!password) return { ok: false, reason: "missing" };
  if (password.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: "short" };
  const loginPassword = env.DEMO_COORDINATOR_PASSWORD ?? "";
  if (loginPassword && sameSecret(password, loginPassword)) return { ok: false, reason: "same" };
  const secret = env.NEXTAUTH_SECRET ?? "";
  if (!secret) return { ok: false, reason: "secret" };
  const key = createHmac("sha256", secret).update(`ops-logs-access\0${password}`).digest();
  return { ok: true, password, key };
}

type OpenConfig = Extract<AccessConfig, { ok: true }>;

function sign(key: Buffer, body: string): string {
  return createHmac("sha256", key).update(body).digest("hex");
}

export function issueAccessToken(config: OpenConfig, nowMs = Date.now()): string {
  const expires = Math.floor(nowMs / 1000) + ACCESS_TTL_SEC;
  const body = `v1.${expires}.${randomBytes(8).toString("hex")}`;
  return `${body}.${sign(config.key, body)}`;
}

export function isAccessTokenValid(token: string | undefined, config: OpenConfig, nowMs = Date.now()): boolean {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const [, expiresText, nonce, signature] = parts;
  if (!/^\d{1,12}$/.test(expiresText) || !/^[0-9a-f]{16}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
    return false;
  }
  const nowSec = Math.floor(nowMs / 1000);
  const expires = Number(expiresText);
  if (expires <= nowSec || expires > nowSec + ACCESS_TTL_SEC + 60) return false;
  const expected = sign(config.key, `v1.${expiresText}.${nonce}`);
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
}

interface Window {
  count: number;
  resetAt: number;
}

/**
 * Счётчик неудачных попыток: на «клиента» и общий на всех. Общий нужен потому, что адрес клиента
 * берётся из заголовка прокси и надёжен лишь отчасти; пока он не исчерпан, перебор всё равно упрётся
 * в потолок. Состояние в памяти процесса (сервис держит один процесс).
 */
export class FailureLimiter {
  private clients = new Map<string, Window>();
  private total: Window = { count: 0, resetAt: 0 };

  constructor(
    private readonly perClient: number,
    private readonly overall: number,
    private readonly windowMs: number,
  ) {}

  check(key: string, now = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const client = this.clients.get(key);
    const clientBlocked = !!client && client.resetAt > now && client.count >= this.perClient;
    const totalBlocked = this.total.resetAt > now && this.total.count >= this.overall;
    if (!clientBlocked && !totalBlocked) return { allowed: true };
    const until = Math.max(clientBlocked && client ? client.resetAt : 0, totalBlocked ? this.total.resetAt : 0);
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((until - now) / 1000)) };
  }

  fail(key: string, now = Date.now()): void {
    const client = this.clients.get(key);
    if (!client || client.resetAt <= now) {
      if (this.clients.size >= MAX_TRACKED_CLIENTS) this.evict(now);
      this.clients.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      client.count += 1;
    }
    if (this.total.resetAt <= now) this.total = { count: 1, resetAt: now + this.windowMs };
    else this.total.count += 1;
  }

  succeed(key: string): void {
    this.clients.delete(key);
  }

  reset(): void {
    this.clients.clear();
    this.total = { count: 0, resetAt: 0 };
  }

  private evict(now: number): void {
    for (const [key, window] of this.clients) {
      if (window.resetAt <= now) this.clients.delete(key);
    }
    if (this.clients.size >= MAX_TRACKED_CLIENTS) {
      const oldest = this.clients.keys().next();
      if (!oldest.done) this.clients.delete(oldest.value);
    }
  }
}

export const unlockLimiter = new FailureLimiter(MAX_FAILURES_PER_CLIENT, MAX_FAILURES_TOTAL, BLOCK_WINDOW_MS);

/**
 * Адрес клиента для счётчика. Берём ПОСЛЕДНИЙ адрес из X-Forwarded-For: его дописывает ближайший
 * прокси, а первые можно подставить в запросе. Если за хостингом несколько прокси, это адрес
 * прокси — тогда счётчик станет общим, что для защиты пароля безопаснее обратного.
 */
export function clientKey(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  const last = forwarded ? forwarded.split(",").pop()?.trim() : "";
  return last || headers.get("x-real-ip")?.trim() || "unknown";
}
