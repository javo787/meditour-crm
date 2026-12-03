import { lockedKeyCount, withKeyLock } from "./keyed-lock";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("withKeyLock", () => {
  it("действия с одним ключом идут строго по очереди, в порядке вызова", async () => {
    const events: string[] = [];
    const run = (name: string, ms: number) =>
      withKeyLock("k", async () => {
        events.push(`${name}:start`);
        await pause(ms);
        events.push(`${name}:end`);
      });

    await Promise.all([run("a", 20), run("b", 1), run("c", 1)]);

    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("разные ключи не ждут друг друга", async () => {
    const events: string[] = [];
    const slow = withKeyLock("one", async () => {
      await pause(30);
      events.push("one");
    });
    const fast = withKeyLock("two", async () => {
      events.push("two");
    });

    await Promise.all([slow, fast]);

    expect(events).toEqual(["two", "one"]);
  });

  it("возвращает результат действия", async () => {
    await expect(withKeyLock("r", async () => 42)).resolves.toBe(42);
  });

  it("ошибка одного действия не блокирует следующие и доходит до вызвавшего", async () => {
    const failing = withKeyLock("e", async () => {
      await pause(5);
      throw new Error("сбой");
    });
    const next = withKeyLock("e", async () => "ok");

    await expect(failing).rejects.toThrow("сбой");
    await expect(next).resolves.toBe("ok");
  });

  it("после завершения всех действий ключи не копятся в памяти", async () => {
    const before = lockedKeyCount();
    await Promise.all([withKeyLock("m1", async () => pause(2)), withKeyLock("m1", async () => pause(2)), withKeyLock("m2", async () => 1)]);
    expect(lockedKeyCount()).toBe(before);
  });
});
