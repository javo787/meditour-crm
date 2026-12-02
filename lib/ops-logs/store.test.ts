import { getDb } from "@/lib/mongodb";
import { makeLogId } from "./ids";
import { __resetStoreState, appendLogs, pruneLogs, queryLogs, sourcesInfo, type NewLogEntry } from "./store";
import { FakeCollection } from "./testing/fake-collection";
import { MAX_DOCS_PER_SOURCE, RETENTION_DAYS } from "./types";

jest.mock("@/lib/mongodb", () => ({ getDb: jest.fn() }));

let col: FakeCollection;

beforeEach(() => {
  __resetStoreState();
  col = new FakeCollection();
  (getDb as jest.Mock).mockResolvedValue({ collection: () => col });
});

const T = Date.UTC(2026, 11, 1, 10, 0, 0);
let seq = 0;

/** Запись с id, который сортируется по ms (как настоящие). */
function entry(ms: number, patch: Partial<NewLogEntry> = {}): NewLogEntry {
  return {
    id: makeLogId(ms, seq++ % 1000, (0x10000000 + seq).toString(16)),
    ts: new Date(ms),
    source: "app",
    msg: `строка ${ms}`,
    ...patch,
  };
}

describe("appendLogs", () => {
  it("очищает текст и определяет уровень, если он не задан", async () => {
    const inserted = await appendLogs([
      entry(T, { msg: 'ответ {"apikey":"SUPERSECRETKEY123"} phone=992123456789' }),
      entry(T + 1, { msg: "[Evolution API] ... ERROR [X] boom", source: "gateway" }),
      entry(T + 2, { msg: "явный уровень", level: "warn" }),
    ]);
    expect(inserted).toBe(3);
    const docs = [...col.docs.values()];
    expect(docs[0].msg).toBe('ответ {"apikey":"[скрыто]"} phone=992•••••6789');
    expect(docs[0].level).toBe("info");
    expect(docs[1].level).toBe("error");
    expect(docs[2].level).toBe("warn");
  });

  it("пустые строки не пишет и в базу не ходит", async () => {
    expect(await appendLogs([])).toBe(0);
    expect(await appendLogs([entry(T, { msg: "   " })])).toBe(0);
    expect(col.insertCalls).toBe(0);
  });

  it("повторная отправка тех же строк — не ошибка и не дубли", async () => {
    const batch = [entry(T), entry(T + 1)];
    expect(await appendLogs(batch)).toBe(2);
    expect(await appendLogs(batch)).toBe(0);
    expect(await appendLogs([...batch, entry(T + 2)])).toBe(1);
    expect(col.docs.size).toBe(3);
  });

  it("настоящие сбои записи пробрасывает", async () => {
    col.insertError = Object.assign(new Error("network"), { code: 6 });
    await expect(appendLogs([entry(T)])).rejects.toThrow("network");
  });

  it("запоминает машину, обрезая имя", async () => {
    await appendLogs([entry(T, { host: "h".repeat(100) })]);
    expect([...col.docs.values()][0].host).toHaveLength(64);
  });
});

describe("индексы", () => {
  it("создаются один раз: срок хранения и поиск по источнику", async () => {
    await appendLogs([entry(T)]);
    await appendLogs([entry(T + 1)]);
    await queryLogs({});
    expect(col.indexes).toEqual([
      { spec: { ts: 1 }, options: { name: "ts_ttl", expireAfterSeconds: RETENTION_DAYS * 86400 } },
      { spec: { source: 1, _id: -1 }, options: { name: "source_id" } },
    ]);
  });

  it("при смене срока хранения пересоздаёт индекс", async () => {
    col.indexErrors = [Object.assign(new Error("IndexOptionsConflict"), { code: 85 })];
    await appendLogs([entry(T)]);
    expect(col.dropped).toEqual(["ts_ttl"]);
    expect(col.indexes[0].options).toMatchObject({ name: "ts_ttl", expireAfterSeconds: RETENTION_DAYS * 86400 });
  });

  it("без индекса срока хранения ничего не пишет и пробует снова при следующем вызове", async () => {
    col.indexErrors = [new Error("connection reset")];
    await expect(appendLogs([entry(T)])).rejects.toThrow("connection reset");
    expect(col.insertCalls).toBe(0);
    expect(await appendLogs([entry(T)])).toBe(1);
  });
});

describe("queryLogs", () => {
  beforeEach(async () => {
    seq = 0;
    await appendLogs(
      Array.from({ length: 10 }, (_, i) =>
        entry(T + i * 1000, {
          source: i % 2 === 0 ? "app" : "gateway",
          level: (["info", "warn", "error", "debug", "info"] as const)[i % 5],
          msg: `событие номер ${i} (скобки) [и] точка.`,
        }),
      ),
    );
  });

  it("отдаёт новые сверху", async () => {
    const { items } = await queryLogs({ limit: 3 });
    expect(items.map((i) => i.message)).toEqual([
      "событие номер 9 (скобки) [и] точка.",
      "событие номер 8 (скобки) [и] точка.",
      "событие номер 7 (скобки) [и] точка.",
    ]);
    expect(items[0]).toEqual({
      id: expect.stringMatching(/^\d{19}-[0-9a-f]+$/),
      ts: new Date(T + 9000).toISOString(),
      source: "gateway",
      level: "info",
      message: "событие номер 9 (скобки) [и] точка.",
    });
  });

  it("листает «старше» без пропусков и повторов, пока не кончится", async () => {
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await queryLogs({ limit: 4, before });
      seen.push(...result.items.map((i) => i.message));
      if (!result.hasMore) break;
      before = result.items[result.items.length - 1].id;
    }
    expect(seen).toHaveLength(10);
    expect(new Set(seen).size).toBe(10);
    expect(seen[0]).toContain("номер 9");
    expect(seen[9]).toContain("номер 0");
  });

  it("hasMore ложно ровно на последней странице", async () => {
    expect((await queryLogs({ limit: 10 })).hasMore).toBe(false);
    expect((await queryLogs({ limit: 9 })).hasMore).toBe(true);
  });

  it("режим «следить»: только новее курсора; при переполнении честно говорит truncated", async () => {
    const all = (await queryLogs({ limit: 200 })).items;
    const cursor = all[3].id; // новее него — 3 записи
    const fresh = await queryLogs({ after: cursor, limit: 10 });
    expect(fresh.items.map((i) => i.id)).toEqual(all.slice(0, 3).map((i) => i.id));
    expect(fresh.truncated).toBe(false);
    expect(fresh.hasMore).toBe(false);

    const overflow = await queryLogs({ after: all[8].id, limit: 3 });
    expect(overflow.items).toHaveLength(3);
    expect(overflow.truncated).toBe(true);
    expect(overflow.hasMore).toBe(false);
  });

  it("фильтрует по источнику, уровню и тексту", async () => {
    expect((await queryLogs({ source: "gateway" })).items).toHaveLength(5);
    expect((await queryLogs({ minLevel: "warn" })).items.map((i) => i.level).sort()).toEqual(["error", "error", "warn", "warn"]);
    expect((await queryLogs({ minLevel: "error" })).items).toHaveLength(2);
    expect((await queryLogs({ minLevel: "debug" })).items).toHaveLength(10);
    expect((await queryLogs({ q: "НОМЕР 3" })).items).toHaveLength(1);
  });

  it("спецсимволы в поиске — обычный текст, а не регулярное выражение", async () => {
    expect((await queryLogs({ q: "(скобки)" })).items).toHaveLength(10);
    expect((await queryLogs({ q: "[и]" })).items).toHaveLength(10);
    expect((await queryLogs({ q: "точка." })).items).toHaveLength(10);
    expect((await queryLogs({ q: ".*" })).items).toHaveLength(0);
    expect((await queryLogs({ q: "(" })).items).toHaveLength(10);
  });

  it("ограничивает размер страницы и игнорирует чужие курсоры", async () => {
    expect((await queryLogs({ limit: 0 })).items).toHaveLength(1);
    expect((await queryLogs({ limit: 100000 })).items).toHaveLength(10);
    expect((await queryLogs({ limit: Number.NaN })).items).toHaveLength(10);
    expect((await queryLogs({ before: "не-курсор" })).items).toHaveLength(10);
  });

  it("при показе ещё раз очищает текст (на случай, если правила стали строже)", async () => {
    col.docs.set("9999999999999000000-deadbeef", {
      _id: "9999999999999000000-deadbeef",
      ts: new Date(T),
      source: "app",
      level: "info",
      msg: 'старая запись {"token":"abcdef123456"}',
    });
    const { items } = await queryLogs({ limit: 1 });
    expect(items[0].message).toBe('старая запись {"token":"[скрыто]"}');
  });
});

describe("sourcesInfo", () => {
  it("показывает время последней записи по каждому источнику", async () => {
    await appendLogs([entry(T, { source: "app" }), entry(T + 5000, { source: "gateway" }), entry(T + 1000, { source: "app" })]);
    expect(await sourcesInfo()).toEqual({
      app: { lastAt: new Date(T + 1000).toISOString() },
      gateway: { lastAt: new Date(T + 5000).toISOString() },
      guard: { lastAt: null },
    });
  });
});

describe("pruneLogs", () => {
  const SAVED = { ...MAX_DOCS_PER_SOURCE };
  afterEach(() => Object.assign(MAX_DOCS_PER_SOURCE, SAVED));

  it("оставляет по каждому источнику только самые новые записи в пределах лимита", async () => {
    Object.assign(MAX_DOCS_PER_SOURCE, { app: 3, gateway: 2, guard: 5 });
    seq = 0;
    await appendLogs([
      ...Array.from({ length: 6 }, (_, i) => entry(T + i, { source: "app" })),
      ...Array.from({ length: 4 }, (_, i) => entry(T + 100 + i, { source: "gateway" })),
      ...Array.from({ length: 2 }, (_, i) => entry(T + 200 + i, { source: "guard" })),
    ]);
    // фоновая уборка из appendLogs могла уже сработать — результат от этого не зависит
    await pruneLogs();
    const left = [...col.docs.values()];
    expect(left.filter((d) => d.source === "app").map((d) => d.ts.getTime()).sort()).toEqual([T + 3, T + 4, T + 5]);
    expect(left.filter((d) => d.source === "gateway").map((d) => d.ts.getTime()).sort()).toEqual([T + 102, T + 103]);
    expect(left.filter((d) => d.source === "guard")).toHaveLength(2);
  });

  it("ничего не удаляет, пока записей не больше лимита", async () => {
    await appendLogs([entry(T), entry(T + 1)]);
    expect(await pruneLogs()).toBe(0);
    expect(col.docs.size).toBe(2);
  });
});
