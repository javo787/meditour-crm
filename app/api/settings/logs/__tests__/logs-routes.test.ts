import { NextRequest } from "next/server";

import { ACCESS_COOKIE, BLOCK_WINDOW_MS, unlockLimiter } from "@/lib/ops-logs/access";
import { queryLogs, sourcesInfo } from "@/lib/ops-logs/store";
import { GET } from "../route";
import { POST as lock } from "../lock/route";
import { POST as unlock } from "../unlock/route";

jest.mock("@/lib/ops-logs/store", () => ({ queryLogs: jest.fn(), sourcesInfo: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }),
  newRequestId: () => "test",
}));

const queryMock = queryLogs as jest.Mock;
const sourcesMock = sourcesInfo as jest.Mock;

const PASSWORD = "correct-horse-battery";
const ENV_KEYS = ["LOGS_PASSWORD", "DEMO_COORDINATOR_PASSWORD", "NEXTAUTH_SECRET"] as const;
const SAVED = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
  process.env.LOGS_PASSWORD = PASSWORD;
  process.env.DEMO_COORDINATOR_PASSWORD = "login-password-1";
  process.env.NEXTAUTH_SECRET = "nextauth-secret-for-tests";
  unlockLimiter.reset();
  queryMock.mockReset().mockResolvedValue({ items: [], hasMore: false, truncated: false });
  sourcesMock.mockReset().mockResolvedValue({ app: { lastAt: null }, gateway: { lastAt: null }, guard: { lastAt: null } });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
});

function request(path: string, init: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { "x-forwarded-for": init.ip ?? "10.0.0.1" };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const tryUnlock = (password: unknown, ip?: string) =>
  unlock(request("/api/settings/logs/unlock", { method: "POST", body: { password }, ip }));

async function openSession(): Promise<string> {
  const res = await tryUnlock(PASSWORD);
  const token = res.cookies.get(ACCESS_COOKIE)?.value;
  if (!token) throw new Error("кука не выдана");
  return `${ACCESS_COOKIE}=${token}`;
}

describe("ввод пароля раздела", () => {
  it("с верным паролем выдаёт подписанную httpOnly-куку, привязанную к адресам раздела", async () => {
    const res = await tryUnlock(PASSWORD);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const cookie = res.cookies.get(ACCESS_COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "strict", path: "/api/settings/logs", maxAge: 3600 });
    expect(cookie?.value).toMatch(/^v1\.\d+\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("в боевом режиме кука ещё и Secure", async () => {
    const env = process.env as Record<string, string | undefined>;
    const saved = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      const res = await tryUnlock(PASSWORD);
      expect(res.cookies.get(ACCESS_COOKIE)?.secure).toBe(true);
    } finally {
      env.NODE_ENV = saved;
    }
  });

  it("с неверным, пустым и нестроковым паролем отвечает 401 и куку не выдаёт", async () => {
    for (const bad of ["wrong-password-123", "", undefined, 12345, { a: 1 }, null]) {
      unlockLimiter.reset(); // шесть подряд с одного адреса уже упёрлись бы в лимит — он проверяется отдельно
      const res = await tryUnlock(bad);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "wrong_password" });
      expect(res.cookies.get(ACCESS_COOKIE)).toBeUndefined();
    }
  });

  it("битое тело — тоже неверный пароль, а не ошибка сервера", async () => {
    const res = await unlock(
      new NextRequest("http://localhost/api/settings/logs/unlock", { method: "POST", body: "{не json" }),
    );
    expect(res.status).toBe(401);
  });

  it("после 5 неудач блокирует даже верный пароль; другой клиент не задет", async () => {
    for (let i = 0; i < 5; i++) expect((await tryUnlock("wrong-password-123")).status).toBe(401);
    const blocked = await tryUnlock(PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.cookies.get(ACCESS_COOKIE)).toBeUndefined();
    const body = await blocked.json();
    expect(body.error).toBe("rate_limited");
    expect(body.retryAfterSec).toBeGreaterThan(BLOCK_WINDOW_MS / 1000 - 5);
    expect(blocked.headers.get("retry-after")).toBe(String(body.retryAfterSec));

    expect((await tryUnlock(PASSWORD, "10.0.0.2")).status).toBe(200);
  });

  it("успешный вход обнуляет счётчик неудач клиента", async () => {
    for (let i = 0; i < 4; i++) await tryUnlock("wrong-password-123");
    expect((await tryUnlock(PASSWORD)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await tryUnlock("wrong-password-123")).status).toBe(401);
  });

  it("общий потолок неудач останавливает перебор с «меняющихся» адресов", async () => {
    for (let i = 0; i < 25; i++) await tryUnlock("wrong-password-123", `203.0.113.${i}`);
    expect((await tryUnlock(PASSWORD, "198.51.100.7")).status).toBe(429);
  });

  it("раздел не настроен: отвечает 503 с причиной и пароль не проверяет", async () => {
    delete process.env.LOGS_PASSWORD;
    const res = await tryUnlock(PASSWORD);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "not_configured", reason: "missing" });

    process.env.LOGS_PASSWORD = "login-password-1";
    expect((await (await tryUnlock("login-password-1")).json()).reason).toBe("same");
    process.env.LOGS_PASSWORD = "short";
    expect((await (await tryUnlock("short")).json()).reason).toBe("short");
  });
});

describe("чтение журнала", () => {
  it("без куки — 401 «закрыто», в базу не ходит", async () => {
    const res = await GET(request("/api/settings/logs"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ locked: true, configured: true });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("с подделанной, чужой или просроченной кукой — 401", async () => {
    const good = (await openSession()).split("=")[1];
    const [v, exp, nonce, sig] = good.split(".");
    const cases = [
      `${v}.${Number(exp) + 100}.${nonce}.${sig}`,
      `${v}.${exp}.${nonce}.${"0".repeat(64)}`,
      "garbage",
    ];
    for (const value of cases) {
      const res = await GET(request("/api/settings/logs", { cookie: `${ACCESS_COOKIE}=${value}` }));
      expect(res.status).toBe(401);
    }
    expect(queryMock).not.toHaveBeenCalled();

    // кука, выданная при другом пароле раздела, перестаёт действовать сразу
    process.env.LOGS_PASSWORD = "another-long-password";
    expect((await GET(request("/api/settings/logs", { cookie: `${ACCESS_COOKIE}=${good}` }))).status).toBe(401);
  });

  it("раздел не настроен — 503 с причиной, даже если кука есть", async () => {
    const cookie = await openSession();
    delete process.env.LOGS_PASSWORD;
    const res = await GET(request("/api/settings/logs", { cookie }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ locked: true, configured: false, reason: "missing" });
  });

  it("с верной кукой отдаёт записи, время последних записей и срок хранения", async () => {
    const items = [{ id: "1764489600123000001-aaaaaaaa", ts: "2026-12-01T10:00:00.000Z", source: "app", level: "info", message: "x" }];
    queryMock.mockResolvedValue({ items, hasMore: true, truncated: false });
    const cookie = await openSession();
    const res = await GET(request("/api/settings/logs", { cookie }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ items, hasMore: true, truncated: false, retentionDays: 3 });
    expect(body.sources.app).toEqual({ lastAt: null });
    expect(typeof body.serverTime).toBe("string");
  });

  it("передаёт фильтры в запрос и приводит их к нужным типам", async () => {
    const cookie = await openSession();
    const cursor = "1764489600123000001-aaaaaaaa";
    await GET(request(`/api/settings/logs?source=gateway&level=warn&q=%D0%BE%D1%88%D0%B8%D0%B1%D0%BA%D0%B0&before=${cursor}&limit=50`, { cookie }));
    expect(queryMock).toHaveBeenCalledWith({
      source: "gateway",
      minLevel: "warn",
      q: "ошибка",
      before: cursor,
      after: undefined,
      limit: 50,
    });
    queryMock.mockClear();
    await GET(request("/api/settings/logs", { cookie }));
    expect(queryMock).toHaveBeenCalledWith({
      source: undefined,
      minLevel: undefined,
      q: undefined,
      before: undefined,
      after: undefined,
      limit: undefined,
    });
  });

  it("время последних записей считает только на первой загрузке, а не на «ещё» и «следить»", async () => {
    const cookie = await openSession();
    const cursor = "1764489600123000001-aaaaaaaa";
    await GET(request("/api/settings/logs", { cookie }));
    expect(sourcesMock).toHaveBeenCalledTimes(1);
    await GET(request(`/api/settings/logs?before=${cursor}`, { cookie }));
    await GET(request(`/api/settings/logs?after=${cursor}`, { cookie }));
    expect(sourcesMock).toHaveBeenCalledTimes(1);
    const body = await (await GET(request(`/api/settings/logs?after=${cursor}`, { cookie }))).json();
    expect(body.sources).toBeNull();
  });

  it("отвергает некорректные параметры, не доходя до базы", async () => {
    const cookie = await openSession();
    for (const query of ["source=etc", "level=trace", "before=x", "after=1764489600123000001", "source=all&level=ALL"]) {
      const res = await GET(request(`/api/settings/logs?${query}`, { cookie }));
      expect(res.status).toBe(400);
    }
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("сбой базы — 500 без подробностей наружу", async () => {
    const cookie = await openSession();
    queryMock.mockRejectedValue(new Error("mongodb+srv://user:secret@host failed"));
    const res = await GET(request("/api/settings/logs", { cookie }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
  });
});

describe("закрытие доступа", () => {
  it("гасит куку сразу", async () => {
    const res = await lock();
    expect(res.status).toBe(200);
    expect(res.cookies.get(ACCESS_COOKIE)).toMatchObject({ value: "", maxAge: 0, path: "/api/settings/logs" });
  });
});
