import {
  addCaseAssistantMessage,
  getCaseAssistantMessages,
  getDocuments,
  getLead,
  getMediaAssetsForLead,
  getMessages,
} from "@/lib/db";
import { ensureChatPhotosRead } from "@/lib/chat-photos";
import { askCaseAssistant } from "@/lib/gemini";
import { ensureTranscriptsForLead } from "@/lib/transcription";

import { POST } from "../route";

jest.mock("@/lib/db", () => ({
  addCaseAssistantMessage: jest.fn(),
  getCaseAssistantMessages: jest.fn(),
  getDocuments: jest.fn(),
  getLead: jest.fn(),
  getMediaAssetsForLead: jest.fn(),
  getMessages: jest.fn(),
}));
jest.mock("@/lib/chat-photos", () => ({
  ...jest.requireActual("@/lib/chat-photos"),
  ensureChatPhotosRead: jest.fn(),
}));
jest.mock("@/lib/gemini", () => ({ askCaseAssistant: jest.fn() }));
jest.mock("@/lib/transcription", () => ({ ensureTranscriptsForLead: jest.fn() }));
jest.mock("@/lib/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger };
  return { createLogger: () => logger, newRequestId: () => "req" };
});

const ctx = { params: { id: "lead1" } };
const post = (text = "Составь запрос врачам") =>
  POST(new Request("http://localhost/api/leads/lead1/case-assistant", { method: "POST", body: JSON.stringify({ text }) }), ctx);

const lead = { id: "lead1", name: "Тестовый Пациент", diagnosis: "" };
const doneDoc = {
  id: "d1", leadId: "lead1", status: "done", include: true, reviewed: false, category: "report",
  title: "Выписка", translationEn: "Synthetic discharge summary text", at: "2026-12-05T08:00:00.000Z", filename: "a.jpg",
};
const userMsg = { id: "u1", role: "user", text: "Составь запрос врачам" };
const botMsg = { id: "a1", role: "assistant", text: "Готово" };

beforeEach(() => {
  jest.resetAllMocks();
  (getLead as jest.Mock).mockResolvedValue(lead);
  (ensureChatPhotosRead as jest.Mock).mockResolvedValue({ queued: 0, reading: 0 });
  (addCaseAssistantMessage as jest.Mock).mockImplementation(async (_id: string, role: string) => (role === "user" ? userMsg : botMsg));
  (getCaseAssistantMessages as jest.Mock).mockResolvedValue([userMsg]);
  (getMessages as jest.Mock).mockResolvedValue([]);
  (getMediaAssetsForLead as jest.Mock).mockResolvedValue([]);
  (getDocuments as jest.Mock).mockResolvedValue([doneDoc]);
  (ensureTranscriptsForLead as jest.Mock).mockResolvedValue(undefined);
  (askCaseAssistant as jest.Mock).mockResolvedValue("Текст запроса");
});

describe("POST /api/leads/[id]/case-assistant — фото читаются один раз", () => {
  it("пока документы читаются: 409, ИИ не вызывается, реплика не сохраняется", async () => {
    (ensureChatPhotosRead as jest.Mock).mockResolvedValue({ queued: 2, reading: 2 });

    const res = await post();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("documents-reading");
    expect(body.error).toContain("«Документах»: 2");
    expect(askCaseAssistant).not.toHaveBeenCalled();
    expect(addCaseAssistantMessage).not.toHaveBeenCalled();
  });

  it("когда всё прочитано, запрос собирается из готовых переводов и без картинок", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect((await res.json()).messages).toEqual([userMsg, botMsg]);
    const args = (askCaseAssistant as jest.Mock).mock.calls[0][0];
    expect(args.leadContext).toContain("Synthetic discharge summary text");
    // сами картинки из чата в запрос не попадают, из базы просятся только голосовые
    expect(getMediaAssetsForLead).toHaveBeenCalledWith("lead1", "audio");
    expect(args.media).toEqual([]);
  });

  it("голосовое без расшифровки прикладывается, с расшифровкой — нет", async () => {
    (getMessages as jest.Mock).mockResolvedValue([
      { id: "v1", from: "patient", text: "", at: "2026-12-05T08:00:00.000Z" },
      { id: "v2", from: "patient", text: "", transcript: "готовая расшифровка", at: "2026-12-05T08:01:00.000Z" },
    ]);
    (getMediaAssetsForLead as jest.Mock).mockResolvedValue([
      { messageId: "v1", kind: "audio", mimeType: "audio/ogg", base64: "AUD1" },
      { messageId: "v2", kind: "audio", mimeType: "audio/ogg", base64: "AUD2" },
    ]);

    await post();

    const args = (askCaseAssistant as jest.Mock).mock.calls[0][0];
    expect(args.media).toEqual([{ mimeType: "audio/ogg", base64: "AUD1" }]);
  });

  it("документ, который не удалось прочитать, не пропадает молча: в запросе есть пометка", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doneDoc, { ...doneDoc, id: "d2", status: "failed" }]);

    await post();

    const args = (askCaseAssistant as jest.Mock).mock.calls[0][0];
    expect(args.leadContext).toContain("1 document file(s)");
  });

  it("нет лида — 404, пустое сообщение — 400, до чтения фото дело не доходит", async () => {
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await post()).status).toBe(404);

    (getLead as jest.Mock).mockResolvedValue(lead);
    expect((await post("")).status).toBe(400);
    expect(ensureChatPhotosRead).not.toHaveBeenCalled();
  });

  it("сбой ИИ: реплика координатора сохранена, ответ 502 — как раньше", async () => {
    (askCaseAssistant as jest.Mock).mockRejectedValue(new Error("лимит"));
    const res = await post();
    expect(res.status).toBe(502);
    expect((await res.json()).messages).toEqual([userMsg]);
  });
});
