import { baseBriefFor, ensureAiBrief, getBriefForDisplay, REGENERATE_COOLDOWN_MS } from "./call-brief-service";
import { getCallLogs, getDocuments, getLead, getMessages, getSavedCallBrief, saveCallBrief } from "@/lib/db";
import { generateWithFallback } from "@/lib/gemini";
import type { CallBrief } from "./call-brief";
import type { CallLog, Lead } from "./types";

jest.mock("@/lib/db", () => ({
  getCallLogs: jest.fn(),
  getDocuments: jest.fn(),
  getLead: jest.fn(),
  getMessages: jest.fn(),
  getSavedCallBrief: jest.fn(),
  saveCallBrief: jest.fn(),
}));
jest.mock("@/lib/gemini", () => ({ generateWithFallback: jest.fn() }));
jest.mock("@/lib/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger };
  return { createLogger: () => logger, newRequestId: () => "req" };
});

const gen = generateWithFallback as jest.Mock;
const NOW = new Date("2026-12-06T08:00:00.000Z");
const PLAN_KEY = "2026-12-05T07:00:00.000Z";

const lead = (over: Partial<Lead> = {}): Lead => ({
  id: "lead1", name: "Тестовый Пациент", phone: "+992900000000", diagnosis: "тестовый диагноз", stage: "estimate_sent",
  assignee: "Джавохир", nextTouch: "2026-12-06T18:59:59.999Z", createdAt: "2026-12-01T00:00:00.000Z", aiPaused: false,
  estimateSentAt: "2026-12-05T07:00:00.000Z", callPlan: { purpose: "after_estimate", attempt: 1, createdAt: PLAN_KEY }, ...over,
});
const reply = (over: Record<string, unknown> = {}) => ({
  text: JSON.stringify({
    language: "tg", goal: "Узнать, что мешает решению", opening: "Салом!",
    topics: [{ title: "Цена", points: ["Спросить про бюджет"] }], questions: ["Что главное?"], cautions: ["Цены из расчёта клиники"], ...over,
  }),
  model: "m1",
});
const savedAi = (over: Partial<CallBrief> = {}): CallBrief => ({
  goal: "g", opening: "o", topics: [{ title: "t", points: ["p"] }], questions: [], cautions: [], source: "ai",
  generatedAt: NOW.toISOString(), planKey: PLAN_KEY, ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  (getLead as jest.Mock).mockResolvedValue(lead());
  (getSavedCallBrief as jest.Mock).mockResolvedValue(null);
  (getMessages as jest.Mock).mockResolvedValue([
    { id: "1", from: "patient", text: "Сколько стоит операция?", at: "2026-12-05T09:00:00.000Z" },
    { id: "2", from: "coordinator", text: "— ИИ поставлен на паузу координатором —", at: "2026-12-05T09:01:00.000Z" },
    { id: "3", from: "ai", text: "Уточню у координатора", at: "2026-12-05T09:02:00.000Z" },
  ]);
  (getDocuments as jest.Mock).mockResolvedValue([
    { id: "d1", status: "done", include: true, title: "Выписка", translationEn: "SECRET-TRANSLATION" },
    { id: "d2", status: "failed", include: true, title: "Не прочитано" },
  ]);
  (getCallLogs as jest.Mock).mockResolvedValue([]);
  gen.mockResolvedValue(reply());
});

describe("baseBriefFor / getBriefForDisplay", () => {
  it("без плана темы нет", async () => {
    expect(baseBriefFor(lead({ callPlan: undefined }), [])).toBeNull();
    expect(await getBriefForDisplay(lead({ callPlan: undefined }), [])).toBeNull();
  });

  it("пока ИИ не отвечал, показывается базовая тема этого плана", async () => {
    const b = await getBriefForDisplay(lead(), [], NOW);
    expect(b).toMatchObject({ source: "base", planKey: PLAN_KEY });
    expect(gen).not.toHaveBeenCalled();
  });

  it("сохранённая тема текущего плана показывается; от прошлого плана — нет", async () => {
    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi());
    expect((await getBriefForDisplay(lead(), [], NOW))?.source).toBe("ai");

    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi({ planKey: "старый-план" }));
    expect((await getBriefForDisplay(lead(), [], NOW))?.source).toBe("base");
  });

  it("сбой чтения сохранённой темы не мешает показать базовую", async () => {
    (getSavedCallBrief as jest.Mock).mockRejectedValue(new Error("база"));
    expect((await getBriefForDisplay(lead(), [], NOW))?.source).toBe("base");
  });

  it("базовая тема опирается на итог прошлого звонка", () => {
    const logs: CallLog[] = [{ id: "c1", leadId: "lead1", at: "2026-12-05T10:00:00.000Z", attempt: 1, outcome: "thinking", summary: "Обсудит с семьёй", objections: [] }];
    const b = baseBriefFor(lead({ callPlan: { purpose: "followup", attempt: 1, createdAt: PLAN_KEY } }), logs, NOW);
    expect(JSON.stringify(b)).toContain("Обсудит с семьёй");
  });
});

describe("ensureAiBrief", () => {
  it("один запрос к ИИ: тема сохраняется с ключом плана", async () => {
    const brief = await ensureAiBrief("lead1", { now: NOW });
    expect(gen).toHaveBeenCalledTimes(1);
    expect(brief).toMatchObject({ source: "ai", planKey: PLAN_KEY, model: "m1" });
    expect(saveCallBrief).toHaveBeenCalledWith("lead1", expect.objectContaining({ planKey: PLAN_KEY }));
  });

  it("запрос содержит переписку без служебных пометок, названия документов, но не их перевод и не картинки", async () => {
    await ensureAiBrief("lead1", { now: NOW });
    const parts = gen.mock.calls[0][0][0].parts;
    expect(parts).toHaveLength(1);
    const text = parts[0].text as string;
    expect(text).toContain("Сколько стоит операция?");
    expect(text).toContain("Уточню у координатора");
    expect(text).not.toContain("поставлен на паузу");
    expect(text).toContain("Documents on file: Выписка");
    expect(text).not.toContain("Не прочитано");
    expect(text).not.toContain("SECRET-TRANSLATION");
    expect(text).toContain("Days since the clinic's answer was sent to the patient: 1");
  });

  it("уже есть ИИ-тема этого плана — второго запроса нет", async () => {
    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi());
    const brief = await ensureAiBrief("lead1", { now: NOW });
    expect(brief?.source).toBe("ai");
    expect(gen).not.toHaveBeenCalled();
  });

  it("тема от прошлого плана не считается: запрашиваем заново", async () => {
    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi({ planKey: "старый-план" }));
    await ensureAiBrief("lead1", { now: NOW });
    expect(gen).toHaveBeenCalledTimes(1);
  });

  it("force обновляет тему, но не чаще раза в минуту", async () => {
    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi({ generatedAt: new Date(NOW.getTime() - 10_000).toISOString() }));
    await ensureAiBrief("lead1", { force: true, now: NOW });
    expect(gen).not.toHaveBeenCalled();

    (getSavedCallBrief as jest.Mock).mockResolvedValue(savedAi({ generatedAt: new Date(NOW.getTime() - REGENERATE_COOLDOWN_MS - 1000).toISOString() }));
    await ensureAiBrief("lead1", { force: true, now: NOW });
    expect(gen).toHaveBeenCalledTimes(1);
  });

  it("нет плана или лида — null без запроса к ИИ", async () => {
    (getLead as jest.Mock).mockResolvedValue(lead({ callPlan: undefined }));
    expect(await ensureAiBrief("lead1")).toBeNull();
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect(await ensureAiBrief("lead2")).toBeNull();
    expect(gen).not.toHaveBeenCalled();
  });

  it("лимит или сбой ИИ: null (останется базовая тема), исключение наружу не летит, ничего не сохраняется", async () => {
    gen.mockRejectedValue(new Error("429"));
    await expect(ensureAiBrief("lead1", { now: NOW })).resolves.toBeNull();
    expect(saveCallBrief).not.toHaveBeenCalled();
    expect(gen).toHaveBeenCalledTimes(1); // повтор при сбое только тратит дневной лимит
  });

  it("неразобранный ответ повторяется один раз, потом null", async () => {
    gen.mockResolvedValue({ text: "не json", model: "m1" });
    await expect(ensureAiBrief("lead1", { now: NOW })).resolves.toBeNull();
    expect(gen).toHaveBeenCalledTimes(2);
    expect(saveCallBrief).not.toHaveBeenCalled();
  });

  it("первый ответ мусор, второй годный — сохраняется второй", async () => {
    gen.mockResolvedValueOnce({ text: "{}", model: "m1" }).mockResolvedValueOnce(reply());
    expect((await ensureAiBrief("lead1", { now: NOW }))?.source).toBe("ai");
    expect(gen).toHaveBeenCalledTimes(2);
  });

  it("два одновременных запроса для одного лида дают один обращение к ИИ", async () => {
    let release!: () => void;
    gen.mockImplementation(() => new Promise((resolve) => { release = () => resolve(reply()); }));
    const a = ensureAiBrief("lead1", { now: NOW });
    const b = ensureAiBrief("lead1", { now: NOW });
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [x, y] = await Promise.all([a, b]);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(x).toBe(y);
  });
});
