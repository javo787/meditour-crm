import {
  getCompletenessReport,
  getDocuments,
  getDossierProfile,
  getLead,
  getMediaAssetsForLead,
  getMessages,
  saveCompletenessReport,
} from "@/lib/db";
import { generateWithFallback } from "@/lib/gemini";
import { ensureTranscriptsForLead } from "@/lib/transcription";
import { BASE_ITEMS, type CompletenessReport } from "@/lib/completeness";

import {
  AUTO_COOLDOWN_MS,
  LeadNotFoundError,
  MAX_ATTACHED_PHOTOS,
  NothingToCheckError,
  runCompletenessCheck,
  startAutoCompletenessCheck,
} from "./completeness-service";

jest.mock("@/lib/db", () => ({
  getCompletenessReport: jest.fn(),
  getDocuments: jest.fn(),
  getDossierProfile: jest.fn(),
  getLead: jest.fn(),
  getMediaAssetsForLead: jest.fn(),
  getMessages: jest.fn(),
  saveCompletenessReport: jest.fn(),
}));
jest.mock("@/lib/gemini", () => ({ generateWithFallback: jest.fn() }));
jest.mock("@/lib/transcription", () => ({ ensureTranscriptsForLead: jest.fn() }));
jest.mock("@/lib/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger };
  return { createLogger: () => logger, newRequestId: () => "req" };
});

const lead = { id: "lead1", name: "Тестовый Пациент", phone: "992000000000", diagnosis: "", anamnesis: undefined, homeLocation: "Душанбе" };
const message = (from: "patient" | "ai", text: string, id = "m") => ({ id, leadId: "lead1", from, text, at: "2026-12-05T08:00:00.000Z" });
const photo = (n: number) => ({ messageId: `msg${n}`, kind: "image" as const, mimeType: "image/jpeg", base64: `b64-${n}` });

function modelReply(statuses: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    patientLanguage: "ru",
    items: BASE_ITEMS.map((i) => ({ id: i.id, status: statuses[i.id] ?? "have", note: "ok" })),
    specificItems: [],
    patientQuestions: [],
    ...extra,
  });
}

const gen = generateWithFallback as jest.Mock;

beforeEach(() => {
  jest.resetAllMocks();
  (ensureTranscriptsForLead as jest.Mock).mockResolvedValue(undefined);
  (getLead as jest.Mock).mockResolvedValue(lead);
  (getMessages as jest.Mock).mockResolvedValue([message("patient", "Здравствуйте, у меня снимки")]);
  (getDocuments as jest.Mock).mockResolvedValue([]);
  (getDossierProfile as jest.Mock).mockResolvedValue({});
  (getMediaAssetsForLead as jest.Mock).mockResolvedValue([]);
  (getCompletenessReport as jest.Mock).mockResolvedValue(null);
  (saveCompletenessReport as jest.Mock).mockResolvedValue(undefined);
  gen.mockResolvedValue({ text: modelReply(), model: "test-model" });
});

describe("runCompletenessCheck", () => {
  it("спрашивает ИИ с JSON-схемой, сохраняет отчёт и возвращает его", async () => {
    gen.mockResolvedValue({ text: modelReply({ recent_tests: "missing" }, { patientQuestions: ["Есть ли свежие анализы?"] }), model: "test-model" });

    const report = await runCompletenessCheck("lead1", "manual");

    const [, , , options] = gen.mock.calls[0];
    expect(options.keepGenerationConfig).toBe(true);
    expect(options.generationConfig.responseMimeType).toBe("application/json");
    expect(options.generationConfig.responseSchema).toBeDefined();
    expect(report).toMatchObject({ readyToSend: false, trigger: "manual", model: "test-model" });
    expect(report.missingRequired).toEqual(["Свежие обследования и анализы"]);
    expect(report.patientQuestions.messages).toEqual(["Есть ли свежие анализы?"]);
    expect(saveCompletenessReport).toHaveBeenCalledWith("lead1", report);
  });

  it("в запрос уходят переписка и факты, а имя и телефон пациента — нет", async () => {
    await runCompletenessCheck("lead1", "manual");

    const contents = gen.mock.calls[0][0];
    const text = contents[0].parts[0].text as string;
    expect(text).toContain("Здравствуйте, у меня снимки");
    expect(text).toContain("Home location: Душанбе");
    expect(text).not.toContain("Тестовый Пациент");
    expect(text).not.toContain("992000000000");
  });

  it("прикладывает только фото, не разобранные в документы, и только самые свежие", async () => {
    const photos = Array.from({ length: MAX_ATTACHED_PHOTOS + 3 }, (_, i) => photo(i + 1));
    (getMediaAssetsForLead as jest.Mock).mockResolvedValue([
      ...photos,
      { messageId: "voice1", kind: "audio", mimeType: "audio/ogg", base64: "audio" },
    ]);
    (getDocuments as jest.Mock).mockResolvedValue([
      { id: "d1", leadId: "lead1", status: "done", include: true, mediaMessageId: "msg1", category: "report", translationEn: "Report text", at: "2026-12-05T08:00:00.000Z" },
    ]);

    const report = await runCompletenessCheck("lead1", "manual");

    const parts = gen.mock.calls[0][0][0].parts;
    const images = parts.filter((p: Record<string, unknown>) => p.inlineData);
    expect(images).toHaveLength(MAX_ATTACHED_PHOTOS);
    // msg1 уже прочитано как документ, аудио не прикладывается; взяты последние по порядку
    const sent = images.map((p: { inlineData: { data: string } }) => p.inlineData.data);
    expect(sent).not.toContain("b64-1");
    expect(sent).not.toContain("audio");
    expect(sent[sent.length - 1]).toBe(`b64-${photos.length}`);
    expect(report.basis.photosAttached).toBe(MAX_ATTACHED_PHOTOS);
    expect(parts[0].text).toContain("older photo(s) from the chat are not attached");
  });

  it("при неразобранном ответе повторяет запрос один раз, потом сообщает об ошибке", async () => {
    gen.mockResolvedValue({ text: "не JSON", model: "m" });
    await expect(runCompletenessCheck("lead1", "manual")).rejects.toThrow("не удалось разобрать");
    expect(gen).toHaveBeenCalledTimes(2);
    expect(saveCompletenessReport).not.toHaveBeenCalled();
  });

  it("если второй ответ нормальный — отчёт сохраняется", async () => {
    gen.mockResolvedValueOnce({ text: "oops", model: "m" }).mockResolvedValueOnce({ text: modelReply(), model: "m2" });
    const report = await runCompletenessCheck("lead1", "manual");
    expect(gen).toHaveBeenCalledTimes(2);
    expect(report.model).toBe("m2");
  });

  it("ошибка ИИ доходит до вызвавшего, ничего не сохраняется", async () => {
    gen.mockRejectedValue(new Error("Gemini API вернул 429"));
    await expect(runCompletenessCheck("lead1", "manual")).rejects.toThrow("429");
    expect(saveCompletenessReport).not.toHaveBeenCalled();
  });

  it("нет лида — LeadNotFoundError, нет ни переписки, ни документов — NothingToCheckError, ИИ не спрашивается", async () => {
    (getLead as jest.Mock).mockResolvedValue(undefined);
    await expect(runCompletenessCheck("lead1", "manual")).rejects.toBeInstanceOf(LeadNotFoundError);

    (getLead as jest.Mock).mockResolvedValue(lead);
    (getMessages as jest.Mock).mockResolvedValue([]);
    await expect(runCompletenessCheck("lead1", "manual")).rejects.toBeInstanceOf(NothingToCheckError);
    expect(gen).not.toHaveBeenCalled();
  });

  it("два одновременных запуска по одному лиду — один запрос к ИИ и один отчёт", async () => {
    let release!: () => void;
    gen.mockImplementation(
      () => new Promise((resolve) => { release = () => resolve({ text: modelReply(), model: "m" }); })
    );

    const first = runCompletenessCheck("lead1", "manual");
    const second = runCompletenessCheck("lead1", "handoff");
    await new Promise((r) => setTimeout(r, 20));
    release();

    const [a, b] = await Promise.all([first, second]);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("после завершения следующий запуск идёт заново", async () => {
    await runCompletenessCheck("lead1", "manual");
    await runCompletenessCheck("lead1", "manual");
    expect(gen).toHaveBeenCalledTimes(2);
  });
});

describe("startAutoCompletenessCheck", () => {
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const previous = (ageMs: number): CompletenessReport => ({
    items: [], score: 0, readyToSend: false, missingRequired: [], patientQuestions: { language: "ru", messages: [] },
    generatedAt: new Date(Date.now() - ageMs).toISOString(), trigger: "manual",
    basis: { messages: 0, documentsRead: 0, documentsPending: 0, photosAttached: 0 },
  });

  it("запускает проверку с пометкой handoff и не бросает наружу", async () => {
    startAutoCompletenessCheck("lead1");
    await flush();
    expect(saveCompletenessReport).toHaveBeenCalledTimes(1);
    expect((saveCompletenessReport as jest.Mock).mock.calls[0][1].trigger).toBe("handoff");
  });

  it("не повторяет проверку, если свежий отчёт уже есть", async () => {
    (getCompletenessReport as jest.Mock).mockResolvedValue(previous(AUTO_COOLDOWN_MS / 2));
    startAutoCompletenessCheck("lead1");
    await flush();
    expect(gen).not.toHaveBeenCalled();
  });

  it("старый отчёт не мешает новой автопроверке", async () => {
    (getCompletenessReport as jest.Mock).mockResolvedValue(previous(AUTO_COOLDOWN_MS * 2));
    startAutoCompletenessCheck("lead1");
    await flush();
    expect(gen).toHaveBeenCalledTimes(1);
  });

  it("сбой ИИ не превращается в необработанное исключение", async () => {
    gen.mockRejectedValue(new Error("лимит"));
    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    startAutoCompletenessCheck("lead1");
    await flush();
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(saveCompletenessReport).not.toHaveBeenCalled();
  });

  it("без переписки и документов молча ничего не делает", async () => {
    (getMessages as jest.Mock).mockResolvedValue([]);
    startAutoCompletenessCheck("lead1");
    await flush();
    expect(gen).not.toHaveBeenCalled();
  });
});
