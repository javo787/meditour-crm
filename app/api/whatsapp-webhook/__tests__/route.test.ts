// Вебхук WhatsApp: порядок и количество ответов бота, когда пациент пишет
// несколько сообщений подряд, а ИИ отвечает долго. Все данные выдуманные.

// Модуль, а не скрипт: иначе имена (load и др.) конфликтуют с глобальными из других тестов.
export {};

const LEAD_ID = "lead-test-1";

interface StoredMessage {
  id: string;
  leadId: string;
  from: "patient" | "ai" | "coordinator";
  text: string;
  at: string;
  deliveryFailed?: boolean;
}

const store = {
  messages: [] as StoredMessage[],
  aiPaused: false,
  nextId: 1,
};

jest.mock("@/lib/logger", () => {
  const logger: any = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  logger.child = () => logger;
  return { createLogger: () => logger, newRequestId: () => "req-test" };
});

jest.mock("@/lib/db", () => ({
  addMessage: jest.fn(async (leadId: string, from: StoredMessage["from"], text: string) => {
    const message: StoredMessage = {
      id: `m${store.nextId++}`,
      leadId,
      from,
      text,
      at: new Date().toISOString(),
    };
    store.messages.push(message);
    return message;
  }),
  claimOutgoingEcho: jest.fn(),
  createDocument: jest.fn(),
  findLeadByPhone: jest.fn(),
  findOrCreateLeadByPhone: jest.fn(async () => ({ lead: currentLead(), created: false })),
  getLead: jest.fn(async () => currentLead()),
  getMessages: jest.fn(async () => store.messages.map((m) => ({ ...m }))),
  hasMessageWithWaId: jest.fn(),
  markMessageDeliveryFailed: jest.fn(),
  recordWebhookHeartbeat: jest.fn(async () => {}),
  saveMediaAsset: jest.fn(),
  updateLead: jest.fn(async (_id: string, patch: { aiPaused?: boolean }) => {
    if (patch.aiPaused !== undefined) store.aiPaused = patch.aiPaused;
  }),
}));

jest.mock("@/lib/documents", () => ({ MAX_DOCUMENT_BYTES: 1_000_000, resolveMimeType: jest.fn() }));

const mockSend = jest.fn(async (..._args: unknown[]) => {});
const mockMarkRead = jest.fn(async (..._args: unknown[]) => false);
jest.mock("@/lib/evolution", () => ({
  fetchMediaBase64: jest.fn(),
  markWhatsAppMessagesRead: (...args: unknown[]) => mockMarkRead(...args),
  sendWhatsAppText: (...args: unknown[]) => mockSend(...args),
}));

const mockAsk = jest.fn();
jest.mock("@/lib/gemini", () => ({ askGemini: (...args: unknown[]) => mockAsk(...args) }));

jest.mock("@/lib/transcription", () => ({
  startTranscription: jest.fn(),
  waitForTranscript: jest.fn(),
  resolveVoiceItems: jest.fn(async (items: unknown[]) => items),
  TRANSCRIPTION_TIMEOUT_MS: 20000,
}));

// Паузы «как у человека» в тестах не нужны.
jest.mock("@/lib/humanize", () => ({
  ...jest.requireActual("@/lib/humanize"),
  readDelayMs: () => 0,
  typingDelayMs: () => 0,
  interBubblePauseMs: () => 0,
}));

jest.mock("@/lib/completeness-service", () => ({ startAutoCompletenessCheck: jest.fn() }));
jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: jest.fn() }));

const mockReactivationReply = jest.fn();
jest.mock("@/lib/reactivation-service", () => ({
  handlePatientReply: (...args: unknown[]) => mockReactivationReply(...args),
}));

function currentLead() {
  return { id: LEAD_ID, name: "Тестовый Пациент", phone: "+10000000001", stage: "first_contact", aiPaused: store.aiPaused };
}

const DEBOUNCE_MS = 8000;

const payload = (waId: string, text: string) => ({
  event: "messages.upsert",
  data: {
    key: { remoteJid: "10000000001@s.whatsapp.net", fromMe: false, id: waId },
    pushName: "Тестовый Пациент",
    messageType: "conversation",
    message: { conversation: text },
  },
});

async function load() {
  jest.resetModules();
  const { POST } = await import("../route");
  const receive = async (waId: string, text: string) => {
    const res = await POST(
      new Request("http://localhost/api/whatsapp-webhook", { method: "POST", body: JSON.stringify(payload(waId, text)) })
    );
    expect(res?.status).toBe(200);
  };
  return { receive };
}

// Управляемый «ответ ИИ»: тест сам решает, когда он готов.
function deferredReply() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const reply = (...messages: string[]) => ({ messages, handoff: false, language: "ru" });
const flush = (ms = 0) => jest.advanceTimersByTimeAsync(ms);
const sentTexts = () => mockSend.mock.calls.map((call) => call[1]);
const askedTexts = (callIndex: number) => (mockAsk.mock.calls[callIndex][0].items as Array<{ text: string }>).map((i) => i.text);

beforeEach(() => {
  // Дата после акции: она не добавляет пузырей в проверки порядка ответов.
  jest.useFakeTimers({ now: new Date("2027-03-01T06:00:00.000Z") });
  store.messages = [];
  store.aiPaused = false;
  store.nextId = 1;
  mockSend.mockClear();
  mockMarkRead.mockClear();
  mockAsk.mockReset();
  mockReactivationReply.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

describe("вебхук WhatsApp: ответ ИИ на несколько сообщений подряд", () => {
  it("пациент дописал, пока ИИ готовил ответ: старый ответ не уходит, пациент получает один ответ на всё", async () => {
    const first = deferredReply();
    const second = deferredReply();
    mockAsk.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { receive } = await load();

    await receive("W1", "Привет! Можно узнать об этом подробнее?");
    await flush(DEBOUNCE_MS); // тишина выдержана, ИИ начал готовить ответ
    expect(mockAsk).toHaveBeenCalledTimes(1);

    await receive("W2", "Сколько стоит?"); // пока ИИ думает, пациент пишет ещё
    first.resolve(reply("Здравствуйте! Я ассистент центра.", "Какой у вас диагноз?"));
    await flush();

    // Раньше этот ответ уходил сразу, а на второе сообщение приходил второй, с новым приветствием.
    expect(mockSend).not.toHaveBeenCalled();
    // Чат не помечается прочитанным ради ответа, которого не будет.
    expect(mockMarkRead).not.toHaveBeenCalled();

    await flush(DEBOUNCE_MS);
    expect(mockAsk).toHaveBeenCalledTimes(2);
    expect(askedTexts(1)).toEqual(["Привет! Можно узнать об этом подробнее?", "Сколько стоит?"]);
    // Оба сообщения в запросе, а в «прошлой переписке» их нет: пациент не «говорит» дважды.
    expect(mockAsk.mock.calls[1][0].history).toEqual([]);

    second.resolve(reply("Стоимость зависит от расчёта клиники.", "Какой диагноз вам поставили?"));
    await flush();

    expect(sentTexts()).toEqual(["Стоимость зависит от расчёта клиники.", "Какой диагноз вам поставили?"]);
  });

  it("если пациент не дописывал, ответ уходит один раз и сразу", async () => {
    mockAsk.mockResolvedValueOnce(reply("Здравствуйте!"));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush();

    expect(mockAsk).toHaveBeenCalledTimes(1);
    expect(sentTexts()).toEqual(["Здравствуйте!"]);
    expect(store.messages.filter((m) => m.from === "ai").map((m) => m.text)).toEqual(["Здравствуйте!"]);
  });

  it("два сообщения с паузой короче дебаунса склеиваются в один запрос к ИИ", async () => {
    mockAsk.mockResolvedValue(reply("Здравствуйте!"));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(3000);
    await receive("W2", "Нужна консультация");
    await flush(DEBOUNCE_MS);
    await flush();

    expect(mockAsk).toHaveBeenCalledTimes(1);
    expect(askedTexts(0)).toEqual(["Добрый день", "Нужна консультация"]);
  });

  it("сбой ИИ, когда пациент уже написал следующее: без пометки «ответьте вручную», ответ готовится заново на всё сразу", async () => {
    const first = deferredReply();
    mockAsk.mockReturnValueOnce(first.promise).mockResolvedValueOnce(reply("Принял оба сообщения."));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await receive("W2", "Вы меня слышите?");
    first.reject(new Error("сервис недоступен"));
    await flush();

    expect(store.messages.some((m) => m.from === "ai" && m.text.startsWith("— ИИ не смог"))).toBe(false);

    await flush(DEBOUNCE_MS);
    await flush();

    expect(askedTexts(1)).toEqual(["Добрый день", "Вы меня слышите?"]);
    expect(sentTexts()).toEqual(["Принял оба сообщения."]);
  });

  it("сбой ИИ без новых сообщений: координатор видит пометку и отвечает вручную", async () => {
    mockAsk.mockRejectedValueOnce(new Error("сервис недоступен"));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush();

    expect(mockSend).not.toHaveBeenCalled();
    expect(store.messages.some((m) => m.from === "ai" && m.text.includes("ИИ не смог ответить"))).toBe(true);
  });

  it("координатор поставил ИИ на паузу, пока готовился ответ: ответ не отправляется", async () => {
    const first = deferredReply();
    mockAsk.mockReturnValueOnce(first.promise);
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    store.aiPaused = true; // координатор взял диалог на себя
    first.resolve(reply("Здравствуйте!"));
    await flush();

    expect(mockSend).not.toHaveBeenCalled();
    expect(store.messages.filter((m) => m.from === "ai")).toEqual([]);
  });

  it("пациент дописал в паузу «прочитано» перед первым пузырём: ничего не уходит, ответ один на всё", async () => {
    mockAsk.mockResolvedValueOnce(reply("Здравствуйте!")).mockResolvedValueOnce(reply("Один ответ на оба сообщения."));
    const { receive } = await load();
    // Ответ уже готов и «прочитано» отправляется — в этот момент приходит новое сообщение.
    mockMarkRead.mockImplementationOnce(async () => {
      await receive("W2", "Ещё вопрос");
      return false;
    });

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush();
    expect(mockSend).not.toHaveBeenCalled();

    await flush(DEBOUNCE_MS);
    await flush();

    expect(askedTexts(1)).toEqual(["Добрый день", "Ещё вопрос"]);
    expect(sentTexts()).toEqual(["Один ответ на оба сообщения."]);
  });

  it("пациент дописал посреди отправки: оставшиеся пузыри не уходят, новое сообщение получает свой ответ следом", async () => {
    mockAsk
      .mockResolvedValueOnce(reply("Первый пузырь.", "Второй пузырь."))
      .mockResolvedValueOnce(reply("Ответ на новое сообщение."));
    const { receive } = await load();
    // Пока уходит первый пузырь, приходит новое сообщение пациента.
    mockSend.mockImplementationOnce(async () => {
      await receive("W2", "Ещё вопрос");
    });

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush();
    expect(sentTexts()).toEqual(["Первый пузырь."]);

    await flush(DEBOUNCE_MS);
    await flush();

    expect(askedTexts(1)).toEqual(["Ещё вопрос"]);
    // Контекст нового ответа: сообщение пациента и то, что бот уже успел сказать.
    expect(mockAsk.mock.calls[1][0].history.map((m: StoredMessage) => m.text)).toEqual(["Добрый день", "Первый пузырь."]);
    expect(sentTexts()).toEqual(["Первый пузырь.", "Ответ на новое сообщение."]);
  });
});

describe("вебхук WhatsApp: ответ на сообщение из «Возврата»", () => {
  it("отмечает ответ даже при паузе ИИ, а сбой отметки не мешает ответить", async () => {
    store.aiPaused = true;
    const { receive } = await load();
    await receive("W1", "Да, интересно");
    expect(mockReactivationReply).toHaveBeenCalledWith(expect.objectContaining({ id: LEAD_ID }));

    store.aiPaused = false;
    mockReactivationReply.mockRejectedValue(new Error("база недоступна"));
    mockAsk.mockResolvedValueOnce(reply("Здравствуйте!"));
    await receive("W2", "Вы тут?");
    await flush(DEBOUNCE_MS);
    await flush();
    expect(sentTexts()).toEqual(["Здравствуйте!"]);
  });
});

describe("вебхук WhatsApp: акция", () => {
  beforeEach(() => jest.setSystemTime(new Date("2026-12-31T06:00:00.000Z")));

  const promoSends = () => sentTexts().filter((t) => String(t).includes("500$"));

  it("бот один раз рассказывает об акции после своего ответа", async () => {
    mockAsk.mockResolvedValueOnce(reply("Здравствуйте!")).mockResolvedValueOnce(reply("Какой диагноз?"));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush(10); // между пузырями есть пауза (здесь нулевая)
    expect(sentTexts()).toHaveLength(2);
    expect(sentTexts()[0]).toBe("Здравствуйте!");
    expect(promoSends()).toHaveLength(1);
    // Модель знает условия, чтобы ответить на вопрос о скидке.
    expect(mockAsk.mock.calls[0][0].hint).toContain("500$");
    expect(store.messages.filter((m) => m.from === "ai")).toHaveLength(2);

    await receive("W2", "Хочу лечиться");
    await flush(DEBOUNCE_MS);
    await flush(10);
    expect(sentTexts()).toHaveLength(3);
    expect(promoSends()).toHaveLength(1);
  });

  it("на «Акция» пациент получает условия, даже если модель ответила, что акции нет", async () => {
    mockAsk.mockResolvedValueOnce(reply("Мы акций не проводим"));
    const { receive } = await load();

    await receive("W1", "Акция");
    await flush(DEBOUNCE_MS);
    await flush(10);

    expect(promoSends()).toHaveLength(1);
    expect(sentTexts()).not.toContain("Мы акций не проводим");
    expect(sentTexts()).toHaveLength(2); // условия и следующий шаг
    expect(store.aiPaused).toBe(false);
  });

  it("не пишет об акции тому, кому уже сказал координатор", async () => {
    store.messages.push({
      id: "c1",
      leadId: LEAD_ID,
      from: "coordinator",
      text: "У нас скидка 500$ до 31 января",
      at: "2026-12-30T06:00:00.000Z",
    });
    mockAsk.mockResolvedValueOnce(reply("Здравствуйте!"));
    const { receive } = await load();

    await receive("W1", "Добрый день");
    await flush(DEBOUNCE_MS);
    await flush();
    expect(sentTexts()).toEqual(["Здравствуйте!"]);
  });
});
