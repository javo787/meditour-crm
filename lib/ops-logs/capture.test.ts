import { captureEnabled, createLogCapture, installConsoleCapture } from "./capture";
import type { NewLogEntry } from "./store";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup(options: Parameters<typeof createLogCapture>[0] extends infer O ? Partial<O> : never = {}) {
  const writes: NewLogEntry[][] = [];
  const write = jest.fn(async (entries: NewLogEntry[]) => {
    writes.push(entries);
  });
  const capture = createLogCapture({ write, flushIntervalMs: 1000, ...options });
  return { capture, write, writes };
}

describe("createLogCapture", () => {
  it("копит строки и пишет одной пачкой по таймеру", async () => {
    const { capture, writes } = setup();
    capture.push("info", "первая");
    capture.push("error", "вторая");
    expect(writes).toHaveLength(0);
    expect(capture.pending()).toBe(2);

    await jest.advanceTimersByTimeAsync(1000);
    expect(writes).toHaveLength(1);
    expect(writes[0].map((e) => [e.level, e.msg, e.source])).toEqual([
      ["info", "первая", "app"],
      ["error", "вторая", "app"],
    ]);
    expect(capture.pending()).toBe(0);
  });

  it("id строк уникальны и сортируются в порядке вывода, даже в одну миллисекунду", async () => {
    const { capture, writes } = setup({ now: () => 1_764_489_600_000 });
    for (let i = 0; i < 50; i++) capture.push("info", `строка ${i}`);
    await capture.flush();
    const ids = writes.flat().map((e) => e.id);
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual(ids);
  });

  it("большую очередь отдаёт частями по batchSize", async () => {
    const { capture, writes } = setup({ batchSize: 2 });
    for (let i = 0; i < 5; i++) capture.push("info", `s${i}`);
    await jest.advanceTimersByTimeAsync(1000);
    await jest.advanceTimersByTimeAsync(10);
    expect(writes.map((w) => w.map((e) => e.msg))).toEqual([["s0", "s1"], ["s2", "s3"], ["s4"]]);
  });

  it("при сбое базы не теряет строки и повторяет с растущей паузой", async () => {
    const calls: number[] = [];
    let fail = 2;
    const delivered: string[] = [];
    const capture = createLogCapture({
      flushIntervalMs: 1000,
      write: async (entries) => {
        calls.push(Date.now());
        if (fail-- > 0) throw new Error("db down");
        delivered.push(...entries.map((e) => e.msg));
      },
    });
    capture.push("info", "важная строка");
    capture.push("warn", "вторая");

    await jest.advanceTimersByTimeAsync(1000); // 1-я попытка, сбой
    expect(calls).toHaveLength(1);
    expect(capture.pending()).toBe(2);
    await jest.advanceTimersByTimeAsync(1500); // пауза растёт: за 1,5 с повтора ещё нет
    expect(calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(600); // 2-я попытка (≈2 с после первой), снова сбой
    expect(calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(4100); // 3-я (≈4 с), успех
    expect(calls).toHaveLength(3);
    expect(delivered).toEqual(["важная строка", "вторая"]);
    expect(capture.pending()).toBe(0);
  });

  it("при переполнении очереди отбрасывает самые старые и сообщает об этом отдельной строкой", async () => {
    let fail = true;
    const delivered: NewLogEntry[][] = [];
    const capture = createLogCapture({
      flushIntervalMs: 1000,
      queueLimit: 3,
      write: async (entries) => {
        if (fail) throw new Error("db down");
        delivered.push(entries);
      },
    });
    for (let i = 1; i <= 5; i++) capture.push("info", `s${i}`);
    expect(capture.pending()).toBe(3);

    await jest.advanceTimersByTimeAsync(1000); // сбой
    fail = false;
    await jest.advanceTimersByTimeAsync(3000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].map((e) => e.msg)).toEqual([
      "Журнал: пропущено строк — 2 (база была недоступна, очередь переполнилась)",
      "s3",
      "s4",
      "s5",
    ]);
    expect(delivered[0][0].level).toBe("warn");

    // после успешной записи счётчик пропусков обнулён: новая запись обходится без предупреждения
    capture.push("info", "после");
    await jest.advanceTimersByTimeAsync(1000);
    expect(delivered[1].map((e) => e.msg)).toEqual(["после"]);
  });

  it("пустые строки игнорирует; после stop() ничего не пишет", async () => {
    const { capture, write } = setup();
    capture.push("info", "");
    capture.push("info", "   \n");
    expect(capture.pending()).toBe(0);
    capture.push("info", "будет потеряна");
    capture.stop();
    capture.push("info", "после остановки");
    await jest.advanceTimersByTimeAsync(5000);
    expect(write).not.toHaveBeenCalled();
  });

  it("не запускает две записи одновременно", async () => {
    let running = 0;
    let maxRunning = 0;
    const capture = createLogCapture({
      flushIntervalMs: 10,
      batchSize: 1,
      write: async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 50));
        running -= 1;
      },
    });
    for (let i = 0; i < 4; i++) capture.push("info", `s${i}`);
    await jest.advanceTimersByTimeAsync(1000);
    expect(maxRunning).toBe(1);
    expect(capture.pending()).toBe(0);
  });
});

describe("captureEnabled", () => {
  const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

  it("включено в боевом режиме при заданной базе", () => {
    expect(captureEnabled(env({ NODE_ENV: "production", MONGODB_URI: "mongodb://x" }))).toBe(true);
  });

  it("не включено без базы и в разработке, пока не включено явно", () => {
    expect(captureEnabled(env({ NODE_ENV: "production" }))).toBe(false);
    expect(captureEnabled(env({ NODE_ENV: "development", MONGODB_URI: "mongodb://x" }))).toBe(false);
    expect(captureEnabled(env({ NODE_ENV: "development", MONGODB_URI: "mongodb://x", OPS_LOGS_CAPTURE: "on" }))).toBe(true);
  });

  it("OPS_LOGS_CAPTURE=off выключает и в боевом режиме", () => {
    for (const off of ["off", "0", "false", " OFF "]) {
      expect(captureEnabled(env({ NODE_ENV: "production", MONGODB_URI: "mongodb://x", OPS_LOGS_CAPTURE: off }))).toBe(false);
    }
  });
});

describe("installConsoleCapture", () => {
  const names = ["log", "info", "warn", "error", "debug"] as const;
  const originals = Object.fromEntries(names.map((n) => [n, console[n]])) as Record<(typeof names)[number], typeof console.log>;
  const savedEnv = { OPS: process.env.OPS_LOGS_CAPTURE, URI: process.env.MONGODB_URI };

  afterEach(() => {
    Object.assign(console, originals);
    delete (globalThis as { __opsLogCapture?: unknown }).__opsLogCapture;
    if (savedEnv.OPS === undefined) delete process.env.OPS_LOGS_CAPTURE;
    else process.env.OPS_LOGS_CAPTURE = savedEnv.OPS;
    if (savedEnv.URI === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = savedEnv.URI;
  });

  it("ничего не делает, если запись выключена", () => {
    delete process.env.OPS_LOGS_CAPTURE;
    delete process.env.MONGODB_URI;
    const before = console.log;
    expect(installConsoleCapture()).toBeNull();
    expect(console.log).toBe(before);
  });

  it("сохраняет прежний вывод в консоль, добавляет запись в журнал и ставится один раз", () => {
    process.env.OPS_LOGS_CAPTURE = "on";
    process.env.MONGODB_URI = "mongodb://localhost/none";
    const stubs = Object.fromEntries(names.map((n) => [n, jest.fn()])) as Record<(typeof names)[number], jest.Mock>;
    Object.assign(console, stubs);

    const capture = installConsoleCapture();
    expect(capture).not.toBeNull();
    expect(installConsoleCapture()).toBe(capture);

    console.log("сообщение %s", "один", { a: 1 });
    console.warn("предупреждение");
    console.error(new Error("сбой"));
    console.debug("отладка");
    console.info("инфо");

    expect(stubs.log).toHaveBeenCalledWith("сообщение %s", "один", { a: 1 });
    expect(stubs.warn).toHaveBeenCalledTimes(1);
    expect(stubs.error).toHaveBeenCalledTimes(1);
    expect(capture?.pending()).toBe(5);
    capture?.stop();
  });

  it("сбой при форматировании не ломает обычный вывод приложения", () => {
    process.env.OPS_LOGS_CAPTURE = "on";
    process.env.MONGODB_URI = "mongodb://localhost/none";
    const log = jest.fn();
    console.log = log;
    const capture = installConsoleCapture();

    const hostile = {
      get boom(): never {
        throw new Error("геттер упал");
      },
      toString() {
        throw new Error("toString упал");
      },
    };
    expect(() => console.log("%s", hostile)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    capture?.stop();
  });
});
