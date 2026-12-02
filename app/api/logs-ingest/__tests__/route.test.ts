import { NextRequest } from "next/server";

import { appendLogs, type NewLogEntry } from "@/lib/ops-logs/store";
import { POST } from "../route";

jest.mock("@/lib/ops-logs/store", () => ({ appendLogs: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }),
  newRequestId: () => "test",
}));

const appendMock = appendLogs as jest.Mock;
const SECRET = "ingest-secret-0123456789abcdef";
const SAVED_SECRET = process.env.LOG_INGEST_SECRET;

// Часы заморожены: «будущее» и «старше срока хранения» считаются от этой точки, а не от дня запуска тестов.
const FIXED_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW);
  process.env.LOG_INGEST_SECRET = SECRET;
  appendMock.mockReset().mockImplementation(async (entries: NewLogEntry[]) => entries.length);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (SAVED_SECRET === undefined) delete process.env.LOG_INGEST_SECRET;
  else process.env.LOG_INGEST_SECRET = SAVED_SECRET;
});

function post(body: unknown, headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }) {
  return new NextRequest("http://localhost/api/logs-ingest", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const NOW = () => "2026-12-01T11:59:59.123456Z"; // чуть раньше «сейчас», с долями миллисекунды

describe("приём журнала с машины: доступ", () => {
  it("выключен, пока секрет не задан или слишком короткий", async () => {
    delete process.env.LOG_INGEST_SECRET;
    expect((await POST(post({ lines: [] }))).status).toBe(503);
    process.env.LOG_INGEST_SECRET = "short-secret";
    expect((await POST(post({ lines: [] }, { authorization: "Bearer short-secret" }))).status).toBe(503);
    expect(appendMock).not.toHaveBeenCalled();
  });

  it("без ключа, с чужим ключом и с другой схемой авторизации — 401, тело не читается и в базу не пишется", async () => {
    for (const headers of [
      {},
      { authorization: "Bearer wrong-secret-0123456789abcdef" },
      { authorization: SECRET },
      { authorization: `Basic ${SECRET}` },
      { authorization: `Bearer ${SECRET}x` },
      { authorization: "Bearer " },
    ] as Record<string, string>[]) {
      const res = await POST(post({ lines: [{ t: NOW(), s: "gateway", m: "x" }] }, headers));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(appendMock).not.toHaveBeenCalled();
  });
});

describe("приём журнала с машины: разбор", () => {
  it("принимает строки, сохраняя источник, уровень, машину и порядок внутри миллисекунды", async () => {
    const stamp = "2026-12-01T10:00:00.123456789Z";
    const res = await POST(
      post({
        host: "evo-vm",
        lines: [
          { t: stamp, s: "gateway", m: "[Evolution API] ERROR [X] boom" },
          { t: "2026-12-01T10:00:00.123456790Z", s: "gateway", m: "[Evolution API] LOG [X] ok", l: "debug" },
          { t: "2026-12-01T10:00:05Z", s: "guard", m: "рестарт контейнера", l: "warn" },
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: 3, rejected: 0 });

    const entries: NewLogEntry[] = appendMock.mock.calls[0][0];
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      source: "gateway",
      host: "evo-vm",
      msg: "[Evolution API] ERROR [X] boom",
      ts: new Date(Date.UTC(2026, 11, 1, 10, 0, 0, 123)),
    });
    expect(entries[0].level).toBeUndefined(); // уровень определит хранилище по тексту
    expect(entries[1].level).toBe("debug"); // а присланный уровень сохраняется
    expect(entries[2]).toMatchObject({ source: "guard", level: "warn" });
    // id: время + доли миллисекунды (456789 < 456790) + хвост из хэша
    expect(entries[0].id).toMatch(/^\d{13}456789-[0-9a-f]{12}$/);
    expect(entries[0].id < entries[1].id).toBe(true);
    expect(entries[1].id < entries[2].id).toBe(true);
  });

  it("id строки зависит только от её содержимого: повторная отправка даёт те же id", async () => {
    const body = { host: "h", lines: [{ t: "2026-12-01T10:00:00.1Z", s: "gateway", m: "одна и та же" }] };
    await POST(post(body));
    await POST(post(body));
    expect(appendMock.mock.calls[0][0][0].id).toBe(appendMock.mock.calls[1][0][0].id);
    await POST(post({ ...body, host: "other" }));
    expect(appendMock.mock.calls[2][0][0].id).not.toBe(appendMock.mock.calls[0][0][0].id);
  });

  it("плохие строки отбрасывает по одной, остальные принимает", async () => {
    const res = await POST(
      post({
        lines: [
          { t: NOW(), s: "gateway", m: "хорошая" },
          { t: "вчера", s: "gateway", m: "время непонятно" },
          { t: NOW(), s: "app", m: "источник app с машины не принимается" },
          { t: NOW(), s: "gateway" },
          { t: NOW(), s: "gateway", m: "x", l: "loud" },
          "просто строка",
          null,
          { t: "2020-01-01T00:00:00Z", s: "gateway", m: "старше срока хранения" },
        ],
      }),
    );
    expect(await res.json()).toEqual({ ok: true, accepted: 1, rejected: 7 });
    expect(appendMock.mock.calls[0][0].map((e: NewLogEntry) => e.msg)).toEqual(["хорошая"]);
  });

  it("время «из будущего» (часы машины ушли вперёд) заменяет на текущее", async () => {
    const future = new Date(FIXED_NOW + 3600_000).toISOString();
    const nearFuture = new Date(FIXED_NOW + 60_000).toISOString(); // небольшой уход часов допустим
    await POST(post({ lines: [{ t: future, s: "gateway", m: "из будущего" }, { t: nearFuture, s: "gateway", m: "чуть вперёд" }] }));
    const [far, near] = appendMock.mock.calls[0][0] as NewLogEntry[];
    expect(far.ts.getTime()).toBe(FIXED_NOW);
    expect(near.ts.toISOString()).toBe(nearFuture);
  });

  it("«пропущено строк» от машины превращает в видимую предупреждающую запись", async () => {
    await POST(post({ host: "evo-vm", lines: [], dropped: 120 }));
    const [entry] = appendMock.mock.calls[0][0] as NewLogEntry[];
    expect(entry).toMatchObject({ source: "guard", level: "warn", host: "evo-vm" });
    expect(entry.msg).toContain("120");
  });

  it("пустая отправка допустима", async () => {
    const res = await POST(post({ lines: [] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: 0, rejected: 0 });
  });
});

describe("приём журнала с машины: защита от мусора", () => {
  it("битый JSON и неверная форма — 400", async () => {
    expect((await POST(post("{не json"))).status).toBe(400);
    expect((await POST(post({}))).status).toBe(400);
    expect((await POST(post({ lines: "нет" }))).status).toBe(400);
    expect((await POST(post({ lines: [], dropped: -1 }))).status).toBe(400);
    expect((await POST(post({ lines: [], host: "x".repeat(65) }))).status).toBe(400);
    expect(appendMock).not.toHaveBeenCalled();
  });

  it("больше 1000 строк за раз — 400; слишком большое тело — 413", async () => {
    const line = { t: NOW(), s: "gateway", m: "x" };
    expect((await POST(post({ lines: Array(1001).fill(line) }))).status).toBe(400);
    expect((await POST(post({ lines: Array(1000).fill(line) }))).status).toBe(200);

    const big = await POST(post({ lines: [{ ...line, m: "y".repeat(900_000) }, { ...line, m: "z".repeat(200_000) }] }));
    expect(big.status).toBe(413);

    const declared = await POST(post({ lines: [] }, { authorization: `Bearer ${SECRET}`, "content-length": "5000000" }));
    expect(declared.status).toBe(413);
  });

  it("сбой записи в базу — 500, чтобы машина повторила отправку", async () => {
    appendMock.mockRejectedValue(new Error("db down"));
    const res = await POST(post({ lines: [{ t: NOW(), s: "gateway", m: "x" }] }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "storage_failed" });
  });
});
