import { generateWithFallback } from "@/lib/gemini";
import { checkDraftText, draftReactivation } from "@/lib/reactivation-draft";
import type { ChatMessage, Lead } from "@/lib/types";

jest.mock("@/lib/gemini", () => ({ generateWithFallback: jest.fn() }));

const gen = generateWithFallback as jest.Mock;
const NOW = new Date("2026-12-27T09:00:00.000Z");

const lead: Lead = {
  id: "l1",
  name: "Пациент",
  phone: "992900000000",
  diagnosis: "Уточняется",
  stage: "first_contact",
  assignee: "—",
  nextTouch: "2026-11-01T00:00:00.000Z",
  createdAt: "2026-11-01T00:00:00.000Z",
  aiPaused: false,
};

const msg = (i: number, from: ChatMessage["from"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${i}`,
  leadId: "l1",
  from,
  text,
  at: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(),
  ...extra,
});

const answer = (value: unknown) => gen.mockResolvedValue({ text: JSON.stringify(value), model: "m" });
const run = (messages: ChatMessage[] = [msg(1, "patient", "салом")]) =>
  draftReactivation({ lead, messages, silentDays: 20, attempt: 1, now: NOW });

beforeEach(() => gen.mockReset());

describe("checkDraftText", () => {
  it.each([
    "Операция стоит $4500",
    "Это 3000 долларов",
    "Всего 5 000 usd",
    "Narxi 2000 $",
    "Арзиши 40000 сомонӣ",
  ])("rejects a price: %s", (text) => {
    expect(checkDraftText(text)).toMatch(/цена/);
  });

  it("rejects links, Arabic script, empty and long texts", () => {
    expect(checkDraftText("Смотрите https://example.com")).toMatch(/ссылка/);
    expect(checkDraftText("سلام")).toMatch(/арабск/);
    expect(checkDraftText("  ")).toMatch(/пуст/);
    expect(checkDraftText("а".repeat(351))).toMatch(/длинн/);
  });

  it("accepts ordinary numbers", () => {
    expect(checkDraftText("Шумо 2 рӯз пеш МРТ фиристодед, боз савол ҳаст?")).toBeNull();
  });
});

describe("draftReactivation", () => {
  it("returns the message without a trailing period", async () => {
    answer({ action: "write", reason: "ждёт ответа по МРТ", language: "tg", message: "Салом, МРТ-и нав доред." });
    await expect(run()).resolves.toEqual({
      action: "write",
      text: "Салом, МРТ-и нав доред",
      language: "tg",
      reason: "ждёт ответа по МРТ",
    });
  });

  it("passes the model's skip through", async () => {
    answer({ action: "skip", reason: "пациент отказался", language: "ru", message: "" });
    await expect(run()).resolves.toEqual({ action: "skip", reason: "пациент отказался" });
  });

  it("turns a price or a non-JSON answer into a skip", async () => {
    answer({ action: "write", reason: "повод", language: "ru", message: "Цена $4500" });
    await expect(run()).resolves.toMatchObject({ action: "skip", reason: expect.stringMatching(/цена/) });

    gen.mockResolvedValue({ text: "Здравствуйте!", model: "m" });
    await expect(run()).resolves.toMatchObject({ action: "skip", reason: expect.stringMatching(/формат/) });
  });

  it("sends dated history, the last 30 messages and voice transcripts", async () => {
    answer({ action: "skip", reason: "x", language: "ru", message: "" });
    const many = Array.from({ length: 35 }, (_, i) => msg(i, "patient", `сообщение-${i}`));
    many.push(msg(40, "coordinator", "🎤 [голосовое сообщение]", { transcript: { text: "боли в спине" } as never }));
    await run(many);

    const [contents, , , options] = gen.mock.calls[0];
    const prompt = contents[0].parts[0].text as string;
    expect(prompt).not.toContain("сообщение-5\n");
    expect(prompt).toContain("сообщение-6");
    expect(prompt).toContain("[01.10] Пациент: сообщение-34");
    expect(prompt).toContain("координатор");
    expect(prompt).toContain("боли в спине");
    expect(prompt).toContain("20");
    expect(options).toMatchObject({ keepGenerationConfig: true });
  });
});
