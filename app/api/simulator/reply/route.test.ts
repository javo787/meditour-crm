import { askGemini } from "@/lib/gemini";
import { BOT_PROMO_TEXTS, PROMO_ANSWER_TEXTS, PROMO_QUESTIONS } from "@/lib/promo";

import { POST } from "./route";

jest.mock("@/lib/gemini", () => ({ askGemini: jest.fn() }));

const ai = askGemini as jest.MockedFunction<typeof askGemini>;

type Turn = { from: "patient" | "ai"; text: string };

async function ask(text: string, history: Turn[] = []) {
  const response = await POST(
    new Request("http://test/api/simulator/reply", {
      method: "POST",
      body: JSON.stringify({ history, message: { text } }),
    })
  );
  return (await response.json()) as { messages: string[] };
}

/** «Тест ИИ» должен отвечать об акции так же, как боевой WhatsApp-бот. */
describe("POST /api/simulator/reply — акция", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2027-01-01T10:00:00+05:00") });
    ai.mockReset();
    ai.mockResolvedValue({ messages: ["Салом! Чӣ шуморо ташвиш медиҳад?"], handoff: false, language: "tg" });
  });

  afterEach(() => jest.useRealTimers());

  it("передаёт ИИ сведения об акции", async () => {
    await ask("Акция");

    expect(ai.mock.calls[0][0].hint).toContain("500$");
  });

  it("добавляет сообщение об акции к первому ответу", async () => {
    const { messages } = await ask("Салом");

    expect(messages).toEqual(["Салом! Чӣ шуморо ташвиш медиҳад?", BOT_PROMO_TEXTS.tg]);
  });

  it("не повторяет акцию, если о ней уже сказано", async () => {
    const { messages } = await ask("Дард дорам", [
      { from: "patient", text: "Салом" },
      { from: "ai", text: BOT_PROMO_TEXTS.tg },
    ]);

    expect(messages).toEqual(["Салом! Чӣ шуморо ташвиш медиҳад?"]);
  });

  it("не добавляет акцию при передаче координатору", async () => {
    ai.mockResolvedValue({ messages: ["Координаторро пайваст мекунам"], handoff: true, language: "tg" });

    const { messages } = await ask("Одам лозим");

    expect(messages).toEqual(["Координаторро пайваст мекунам"]);
  });

  it("на «Акция» не даёт ответить, что акции нет", async () => {
    ai.mockResolvedValue({ messages: ["Мо ягон аксия надорем"], handoff: false, language: "tg" });

    const { messages } = await ask("Акция", [
      { from: "patient", text: "Салом" },
      { from: "ai", text: "Салом! Чӣ шуморо ташвиш медиҳад?" },
    ]);

    expect(messages).toEqual([PROMO_ANSWER_TEXTS.tg, PROMO_QUESTIONS.tg]);
  });

  it("после 31 января акции нет ни в подсказке, ни в ответе", async () => {
    jest.setSystemTime(new Date("2027-02-01T00:00:00+05:00"));

    const { messages } = await ask("Салом");

    expect(ai.mock.calls[0][0].hint).toBeUndefined();
    expect(messages).toEqual(["Салом! Чӣ шуморо ташвиш медиҳад?"]);
  });
});
