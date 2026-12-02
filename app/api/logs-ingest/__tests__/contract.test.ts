import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NextRequest } from "next/server";

import { getDb } from "@/lib/mongodb";
import { __resetStoreState, queryLogs, sourcesInfo } from "@/lib/ops-logs/store";
import { FakeCollection } from "@/lib/ops-logs/testing/fake-collection";
import { POST } from "../route";

// Сквозная проверка с отправителем: тело, которое составляет `guard.py ship-logs`
// (ops/evolution/fixtures/ship-payload.json, его же сверяет тест Python), проходит настоящие
// приёмник, очистку и хранилище и читается обратно тем же запросом, что и раздел «Журналы».
// Подставлена только база (FakeCollection) и часы.

jest.mock("@/lib/mongodb", () => ({ getDb: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }),
  newRequestId: () => "test",
}));

type ShipLine = { t: string; s: "gateway" | "guard"; m: string; l: string };
type ShipPayload = { host: string; lines: ShipLine[] };

const SECRET = "ingest-secret-0123456789abcdef";
const SAVED_SECRET = process.env.LOG_INGEST_SECRET;
const FIXED_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const payload = JSON.parse(
  readFileSync(join(__dirname, "../../../../ops/evolution/fixtures/ship-payload.json"), "utf8"),
) as ShipPayload;

let col: FakeCollection;

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW);
  process.env.LOG_INGEST_SECRET = SECRET;
  __resetStoreState();
  col = new FakeCollection();
  (getDb as jest.Mock).mockResolvedValue({ collection: () => col });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (SAVED_SECRET === undefined) delete process.env.LOG_INGEST_SECRET;
  else process.env.LOG_INGEST_SECRET = SAVED_SECRET;
});

function post(body: unknown) {
  return new NextRequest("http://localhost/api/logs-ingest", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body),
  });
}

describe("контракт с отправителем журнала (guard.py ship-logs)", () => {
  it("тело отправителя принимается целиком: ни одной отброшенной строки", async () => {
    expect(payload.lines.length).toBeGreaterThan(8);
    const res = await POST(post(payload));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: payload.lines.length, rejected: 0 });
    expect(col.docs.size).toBe(payload.lines.length);
  });

  it("записи читаются обратно: источник, уровень, порядок и многострочный текст сохранены", async () => {
    await POST(post(payload));
    const page = await queryLogs({ limit: 200 });
    expect(page.items).toHaveLength(payload.lines.length);

    // «Новые сверху»: порядок обратный отправленному (тот идёт от старых к новым).
    const sent = [...payload.lines].reverse();
    expect(page.items.map((e) => [e.source, e.level])).toEqual(sent.map((l) => [l.s, l.l]));
    expect(page.items.map((e) => e.ts)).toEqual(sent.map((l) => `${l.t.slice(0, 23)}Z`));

    const dump = page.items.find((e) => e.level === "error" && e.message.includes("ECONNREFUSED"));
    expect(dump?.message).toContain("\n  code: 'ECONNREFUSED',");
    expect(dump?.message).toContain("at TCPConnectWrap.afterConnect");
  });

  it("сервер дополнительно маскирует номера в том, что прислала машина", async () => {
    await POST(post(payload));
    const all = (await queryLogs({ limit: 200 })).items.map((e) => e.message).join("\n");
    expect(all).not.toContain("992000000000"); // «Phone number: 992000000000» из журнала Evolution
    expect(all).toContain("992•••••0000");
    expect(all).toContain("контейнер убит (код 137)"); // обычный текст не страдает
  });

  it("раздел «Канал связи» видит и записи контейнера, и события, а «Сторож» — свои", async () => {
    await POST(post(payload));
    const gateway = await queryLogs({ source: "gateway", limit: 200 });
    const guard = await queryLogs({ source: "guard", limit: 200 });
    expect(gateway.items.length).toBe(payload.lines.filter((l) => l.s === "gateway").length);
    expect(guard.items.length).toBe(payload.lines.filter((l) => l.s === "guard").length);
    expect(guard.items.some((e) => e.message.startsWith("ядро: Out of memory"))).toBe(true);
    expect(guard.items.some((e) => e.message.startsWith("память: доступно"))).toBe(true);

    const info = await sourcesInfo();
    expect(info.gateway.lastAt).toBe("2026-11-30T10:04:10.000Z");
    expect(info.guard.lastAt).toBe("2026-11-30T10:05:00.000Z");
  });

  it("повторная отправка того же тела (после обрыва связи) не создаёт дублей", async () => {
    await POST(post(payload));
    const again = await POST(post(payload));
    expect(await again.json()).toMatchObject({ ok: true, rejected: 0 });
    expect(col.docs.size).toBe(payload.lines.length);
  });

  it("фильтр «ошибки» показывает ошибки обоих источников", async () => {
    await POST(post(payload));
    const errors = await queryLogs({ minLevel: "error", limit: 200 });
    expect(errors.items.length).toBe(payload.lines.filter((l) => l.l === "error").length);
    expect(new Set(errors.items.map((e) => e.source))).toEqual(new Set(["gateway", "guard"]));
  });
});
