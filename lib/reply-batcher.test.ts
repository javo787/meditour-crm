import { contextBeforeBatch, DEFAULT_MAX_SUPERSEDES, ReplyBatch, ReplyBatcher } from "./reply-batcher";

// Все данные выдуманные: ни номера, ни идентификаторы не из реальных лидов.
const LEAD = "lead-test-1";
const OTHER_LEAD = "lead-test-2";
const PHONE = "+10000000001";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Item = { text: string; messageId?: string };

function makeBatcher(handle: (batch: ReplyBatch<Item>) => Promise<void>, extra: { maxSupersedes?: number; onError?: jest.Mock } = {}) {
  return new ReplyBatcher<Item>({ debounceMs: 20, handle, ...extra });
}

describe("ReplyBatcher: склейка сообщений", () => {
  it("сообщения, пришедшие подряд, уходят одной пачкой, в порядке прихода", async () => {
    const batches: ReplyBatch<Item>[] = [];
    const batcher = makeBatcher(async (batch) => {
      batches.push(batch);
    });

    expect(batcher.push(LEAD, PHONE, { text: "первое" })).toBe(1);
    await wait(8);
    expect(batcher.push(LEAD, PHONE, { text: "второе" })).toBe(2);
    await wait(8);
    expect(batcher.push(LEAD, PHONE, { text: "третье" })).toBe(3);
    await wait(80);

    expect(batches).toHaveLength(1);
    expect(batches[0].items.map((i) => i.text)).toEqual(["первое", "второе", "третье"]);
    expect(batches[0]).toMatchObject({ leadId: LEAD, phone: PHONE, supersedes: 0 });
    expect(batcher.hasPending(LEAD)).toBe(false);
  });

  it("пока тишина не выдержана, пачка считается необработанной", async () => {
    const batcher = makeBatcher(async () => {});
    batcher.push(LEAD, PHONE, { text: "привет" });
    expect(batcher.hasPending(LEAD)).toBe(true);
    await wait(60);
    expect(batcher.hasPending(LEAD)).toBe(false);
  });
});

describe("ReplyBatcher: очередь по лиду", () => {
  it("вторая пачка того же лида не начинается, пока идёт первая", async () => {
    const events: string[] = [];
    const batcher = makeBatcher(async (batch) => {
      const name = batch.items.map((i) => i.text).join("+");
      events.push(`${name}:start`);
      await wait(70);
      events.push(`${name}:end`);
    });

    batcher.push(LEAD, PHONE, { text: "a" });
    await wait(40); // первая пачка уже пошла (20 мс тишины) и идёт ещё ~50 мс
    batcher.push(LEAD, PHONE, { text: "b" });
    await wait(250);

    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });

  it("пачки разных лидов не ждут друг друга", async () => {
    const events: string[] = [];
    const batcher = makeBatcher(async (batch) => {
      events.push(`${batch.leadId}:start`);
      await wait(40);
      events.push(`${batch.leadId}:end`);
    });

    batcher.push(LEAD, PHONE, { text: "a" });
    batcher.push(OTHER_LEAD, "+10000000002", { text: "b" });
    await wait(150);

    expect(events.slice(0, 2).sort()).toEqual([`${LEAD}:start`, `${OTHER_LEAD}:start`].sort());
    expect(events).toHaveLength(4);
  });

  it("сообщение, пришедшее, пока пачка уже стоит в очереди, попадает в неё, а не в отдельный ответ", async () => {
    const batches: string[][] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const batcher = makeBatcher(async (batch) => {
      batches.push(batch.items.map((i) => i.text));
      if (batches.length === 1) await firstHeld;
    });

    batcher.push(LEAD, PHONE, { text: "p1" });
    await wait(40); // p1 взята в работу и держит очередь
    batcher.push(LEAD, PHONE, { text: "p2" });
    await wait(40); // тишина выдержана: пачка с p2 стоит в очереди
    batcher.push(LEAD, PHONE, { text: "p3" });
    releaseFirst();
    await wait(80);

    expect(batches).toEqual([["p1"], ["p2", "p3"]]);
  });

  it("ошибка обработчика уходит в onError и не блокирует следующие пачки", async () => {
    const onError = jest.fn();
    let calls = 0;
    const batcher = makeBatcher(
      async () => {
        calls++;
        if (calls === 1) throw new Error("сбой обработки");
      },
      { onError }
    );

    batcher.push(LEAD, PHONE, { text: "a" });
    await wait(50);
    batcher.push(LEAD, PHONE, { text: "b" });
    await wait(50);

    expect(calls).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(LEAD, expect.objectContaining({ message: "сбой обработки" }));
  });
});

describe("ReplyBatcher: отмена устаревшего ответа (supersede)", () => {
  it("если пациент дописал, пока ИИ готовил ответ, сообщения возвращаются в новую пачку и ответ один", async () => {
    const sent: string[][] = [];
    const supersedeResults: boolean[] = [];
    const batcher = makeBatcher(async (batch) => {
      await wait(60); // «генерация» ответа
      if (batcher.supersede(batch)) {
        supersedeResults.push(true);
        return; // как в webhook: готовый ответ не уходит
      }
      supersedeResults.push(false);
      sent.push(batch.items.map((i) => i.text));
    });

    batcher.push(LEAD, PHONE, { text: "Здравствуйте, расскажите подробнее" });
    await wait(40); // генерация идёт
    batcher.push(LEAD, PHONE, { text: "Сколько стоит?" });
    await wait(300);

    expect(supersedeResults).toEqual([true, false]);
    // Раньше здесь уходили два ответа (два приветствия подряд); теперь — один, на оба сообщения.
    expect(sent).toEqual([["Здравствуйте, расскажите подробнее", "Сколько стоит?"]]);
  });

  it("порядок сообщений сохраняется: старые — раньше новых", async () => {
    let second: ReplyBatch<Item> | undefined;
    const batcher = makeBatcher(async (batch) => {
      if (!second && batch.items.length === 1) {
        await wait(50);
        batcher.supersede(batch);
        return;
      }
      second = batch;
    });

    batcher.push(LEAD, PHONE, { text: "раньше" });
    await wait(40);
    batcher.push(LEAD, PHONE, { text: "позже" });
    await wait(250);

    expect(second?.items.map((i) => i.text)).toEqual(["раньше", "позже"]);
    expect(second?.supersedes).toBe(1);
  });

  it("false, если новых сообщений нет: ответ нужно отправлять", async () => {
    const results: boolean[] = [];
    const batcher = makeBatcher(async (batch) => {
      results.push(batcher.supersede(batch));
    });
    batcher.push(LEAD, PHONE, { text: "один" });
    await wait(60);
    expect(results).toEqual([false]);
  });

  it("не отменяет ответ бесконечно: после лимита отмен ответ всё равно отправляется", async () => {
    // Пациент пишет без остановки: следующее сообщение приходит прямо во время подготовки ответа.
    const arriving = ["m2", "m3", "m4"];
    const outcomes: Array<{ items: string[]; superseded: boolean }> = [];
    const batcher = makeBatcher(async (batch) => {
      const next = arriving.shift();
      if (next) batcher.push(LEAD, PHONE, { text: next });
      await wait(10); // «генерация» ответа
      const superseded = batcher.supersede(batch);
      outcomes.push({ items: batch.items.map((i) => i.text), superseded });
    });

    batcher.push(LEAD, PHONE, { text: "m1" });
    await wait(400);

    expect(DEFAULT_MAX_SUPERSEDES).toBe(2);
    expect(outcomes).toEqual([
      { items: ["m1"], superseded: true },
      { items: ["m1", "m2"], superseded: true },
      // третий раз ответ уже не отменяется, хотя m4 пришло: ответ уходит на накопленные сообщения
      { items: ["m1", "m2", "m3"], superseded: false },
      // а m4 получает свой ответ следующей пачкой
      { items: ["m4"], superseded: false },
    ]);
  });

  it("лимит отмен можно задать", async () => {
    const batcher = makeBatcher(async () => {}, { maxSupersedes: 0 });
    const batch: ReplyBatch<Item> = { leadId: LEAD, phone: PHONE, items: [{ text: "a" }], supersedes: 0 };
    batcher.push(LEAD, PHONE, { text: "b" });
    expect(batcher.supersede(batch)).toBe(false);
  });
});

describe("contextBeforeBatch", () => {
  const history = [
    { id: "m1", from: "patient", text: "раньше" },
    { id: "m2", from: "ai", text: "ответ бота" },
    { id: "m3", from: "patient", text: "пачка 1" },
    { id: "m4", from: "patient", text: "пачка 2" },
  ];

  it("убирает сообщения пачки и всё, что после них", () => {
    expect(contextBeforeBatch(history, [{ messageId: "m3" }, { messageId: "m4" }]).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("не путается, когда в историю уже попало более новое сообщение пациента", () => {
    // Пока готовился ответ на m3, пациент прислал m4: m4 в контекст «до пачки» не попадает.
    expect(contextBeforeBatch(history, [{ messageId: "m3" }]).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("если сообщений пачки в истории нет — отрезает столько же с конца", () => {
    expect(contextBeforeBatch(history, [{ messageId: "нет-такого" }, {}]).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("пустая пачка оставляет историю как есть", () => {
    expect(contextBeforeBatch(history, [])).toEqual(history);
  });
});
