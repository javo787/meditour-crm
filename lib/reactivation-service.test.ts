import * as db from "@/lib/db";
import { BOT_PROMO_TEXTS, PROMO_TEXTS } from "@/lib/promo";
import { sendWhatsAppText } from "@/lib/evolution";
import { draftReactivation } from "@/lib/reactivation-draft";
import {
  addToPromo,
  dismissForever,
  generateDrafts,
  preparePromo,
  getBoard,
  handlePatientReply,
  startRewrite,
  sendReactivation,
  startGeneration,
} from "@/lib/reactivation-service";
import { notifyCoordinator } from "@/lib/telegram-alerts";
import { ensureTranscriptsForLead } from "@/lib/transcription";
import type { ChatMessage, Lead, Reactivation } from "@/lib/types";

// 14:00 в Душанбе — внутри окна отправки.
const NOW = new Date("2026-12-27T09:00:00.000Z");
const at = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * 1000).toISOString();
const daysAgo = (n: number) => at(n * 86_400);

const state = {
  leads: [] as Lead[],
  messages: [] as ChatMessage[],
  records: [] as Reactivation[],
  id: 0,
};

jest.mock("@/lib/db", () => ({
  getLeads: jest.fn(async () => state.leads),
  getLead: jest.fn(async (id: string) => state.leads.find((l) => l.id === id)),
  getMessages: jest.fn(async (leadId: string) => state.messages.filter((m) => m.leadId === leadId)),
  updateLead: jest.fn(async (id: string, patch: Partial<Lead>) => {
    Object.assign(state.leads.find((l) => l.id === id)!, patch);
  }),
  addMessage: jest.fn(async (leadId: string, from: ChatMessage["from"], text: string) => {
    const message = { id: `m${state.id++}`, leadId, from, text, at: NOW.toISOString() };
    state.messages.push(message);
    return message;
  }),
  markMessageDeliveryFailed: jest.fn(async (id: string) => {
    state.messages.find((m) => m.id === id)!.deliveryFailed = true;
  }),
}));

jest.mock("@/lib/reactivation-store", () => ({
  listReactivations: jest.fn(async () => state.records.map((r) => ({ ...r }))),
  insertReactivation: jest.fn(async (r: Omit<Reactivation, "id">) => {
    const record = { id: `r${state.id++}`, ...r };
    state.records.push(record);
    return record;
  }),
  patchReactivation: jest.fn(async (id: string, patch: Partial<Reactivation>) => {
    Object.assign(state.records.find((r) => r.id === id)!, patch);
  }),
  markStale: jest.fn(async (id: string) => {
    const record = state.records.find((r) => r.id === id && r.status === "draft");
    if (record) record.status = "stale";
  }),
  replaceDraft: jest.fn(async (id: string, patch: Partial<Reactivation>) => {
    const record = state.records.find((r) => r.id === id && r.status === "draft");
    if (record) Object.assign(record, patch);
    return Boolean(record);
  }),
  claimDraft: jest.fn(async (id: string) => {
    const record = state.records.find((r) => r.id === id && r.status === "draft");
    if (!record) return false;
    record.status = "sending";
    return true;
  }),
  markReplied: jest.fn(async (leadId: string, repliedAt: string) => {
    const open = state.records.filter((r) => r.leadId === leadId && r.status === "sent" && !r.repliedAt);
    open.forEach((r) => (r.repliedAt = repliedAt));
    return open.length > 0;
  }),
  getMessagesByLeadIds: jest.fn(async (ids: string[]) => {
    return new Map(ids.map((id) => [id, state.messages.filter((m) => m.leadId === id)]));
  }),
}));

jest.mock("@/lib/reactivation", () => ({ ...jest.requireActual("@/lib/reactivation"), DRAFT_GAP_MS: 7 }));
jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: jest.fn() }));
jest.mock("@/lib/transcription", () => ({ ensureTranscriptsForLead: jest.fn() }));
jest.mock("@/lib/reactivation-draft", () => ({ draftReactivation: jest.fn() }));
jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: jest.fn() }));

const send = sendWhatsAppText as jest.Mock;
const transcribe = ensureTranscriptsForLead as jest.Mock;
/** Расшифровка меняет сообщение в базе: ранее прочитанный объект остаётся без текста. */
const hearVoices = async () => {
  state.messages[0] = { ...state.messages[0], transcript: { text: "боли в спине" } as never };
};
const draft = draftReactivation as jest.Mock;

function addLead(id: string, patch: Partial<Lead> = {}) {
  state.leads.push({
    id,
    name: `Лид ${id}`,
    phone: "992900000000",
    diagnosis: "Уточняется",
    stage: "first_contact",
    assignee: "—",
    nextTouch: daysAgo(20),
    createdAt: daysAgo(30),
    aiPaused: false,
    ...patch,
  });
  state.messages.push({ id: `p-${id}`, leadId: id, from: "patient", text: "салом", at: daysAgo(20) });
}

function addDraft(leadId: string, patch: Partial<Reactivation> = {}): Reactivation {
  const record: Reactivation = {
    id: `d-${leadId}`,
    leadId,
    status: "draft",
    createdAt: NOW.toISOString(),
    text: "Салом, МРТ доред?",
    reason: "МРТ",
    basedOnMessageAt: daysAgo(20),
    ...patch,
  };
  state.records.push(record);
  return record;
}

const input = { text: "Салом, МРТ доред?", aiContinues: true };

beforeEach(() => {
  state.leads = [];
  state.messages = [];
  state.records = [];
  jest.clearAllMocks();
  delete (globalThis as { reactivationGeneration?: unknown }).reactivationGeneration;
  delete (globalThis as { reactivationRewrites?: unknown }).reactivationRewrites;
  send.mockResolvedValue(undefined);
  draft.mockResolvedValue({ action: "write", text: "Салом", language: "tg", reason: "повод" });
});

describe("generateDrafts", () => {
  it("prepares every waiting lead in one run and records skips", async () => {
    ["a", "b", "c", "d"].forEach((id) => addLead(id));
    draft.mockResolvedValueOnce({ action: "skip", reason: "отказ" });

    await expect(generateDrafts(NOW)).resolves.toMatchObject({ created: 3, skipped: 1 });
    expect(state.records.map((r) => r.status)).toEqual(["skipped", "draft", "draft", "draft"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("pauses between drafts so the bot keeps its share of the AI", async () => {
    ["a", "b", "c"].forEach((id) => addLead(id));
    const timer = jest.spyOn(global, "setTimeout");
    await generateDrafts(NOW);
    expect(timer.mock.calls.filter(([, ms]) => ms === 7)).toHaveLength(2);
    timer.mockRestore();
  });

  it("stops at 15 drafts a day", async () => {
    Array.from({ length: 18 }, (_, i) => `l${i}`).forEach((id) => addLead(id));
    await generateDrafts(NOW);
    await generateDrafts(NOW);
    expect(state.records).toHaveLength(15);
  });

  it("stops at 40 AI calls a day", async () => {
    Array.from({ length: 45 }, (_, i) => `l${i}`).forEach((id) => addLead(id));
    draft.mockResolvedValue({ action: "skip", reason: "нечего" });
    await generateDrafts(NOW);
    expect(draft).toHaveBeenCalledTimes(40);
  });

  it("keeps what was made when the AI fails midway", async () => {
    ["a", "b", "c"].forEach((id) => addLead(id));
    draft
      .mockResolvedValueOnce({ action: "write", text: "Салом", language: "tg", reason: "x" })
      .mockRejectedValueOnce(new Error("429 quota"));

    const result = await generateDrafts(NOW);
    expect(result).toMatchObject({ created: 1, skipped: 0 });
    expect(result.error).toMatch(/ИИ/);
    expect(state.records).toHaveLength(1);
  });

  it("says why nothing more is prepared", async () => {
    for (let i = 0; i < 15; i++) addDraft(`s${i}`, { status: "sent", sentAt: at(3600 + i) });
    addLead("a");
    const result = await generateDrafts(NOW);
    expect(result.created).toBe(0);
    expect(result.error).toMatch(/лимит/);
  });
});

describe("voice messages", () => {
  it("are transcribed before writing, and the draft sees the text", async () => {
    addLead("a");
    transcribe.mockImplementationOnce(hearVoices);
    await generateDrafts(NOW);
    expect(transcribe).toHaveBeenCalledWith("a", { limit: 10, concurrency: 1 });
    expect(draft.mock.calls[0][0].messages[0].transcript).toMatchObject({ text: "боли в спине" });
  });

  it("leave a lead alone who wrote while they were being transcribed", async () => {
    addLead("a");
    transcribe.mockImplementationOnce(async () => {
      state.messages.push({ id: "new", leadId: "a", from: "patient", text: "я тут", at: NOW.toISOString() });
    });
    await expect(generateDrafts(NOW)).resolves.toMatchObject({ created: 0, skipped: 0 });
    expect(draft).not.toHaveBeenCalled();
    expect(state.records).toEqual([]);
  });

  it("are transcribed before rewriting too", async () => {
    addLead("a");
    addDraft("a");
    transcribe.mockImplementationOnce(hearVoices);
    await startRewrite("d-a", NOW);
    await new Promise((r) => setTimeout(r, 0));
    expect(draft.mock.calls[0][0].messages[0].transcript).toMatchObject({ text: "боли в спине" });
  });
});

describe("startGeneration", () => {
  it("answers at once, works on in the background and does not start twice", async () => {
    addLead("a");
    let finish!: () => void;
    draft.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ action: "write", text: "Салом", language: "tg", reason: "x" });
        })
    );

    expect(startGeneration(NOW)).toMatchObject({ running: true, created: 0 });
    expect(startGeneration(NOW)).toMatchObject({ running: true });
    await new Promise((r) => setTimeout(r, 0));
    expect((await getBoard(NOW)).generation).toMatchObject({ running: true });

    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(draft).toHaveBeenCalledTimes(1);
    expect((await getBoard(NOW)).generation).toMatchObject({ running: false, created: 1 });
    // Вчерашний прогон сегодня уже не показываем.
    expect((await getBoard(new Date(NOW.getTime() + 86_400_000))).generation).toBeNull();
  });
});

describe("startRewrite", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const card = async () => (await getBoard(NOW)).drafts[0];

  beforeEach(() => {
    addLead("a");
    addDraft("a");
  });

  it("answers at once and replaces the text in the background", async () => {
    let finish!: () => void;
    draft.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ action: "write", text: "Нав", language: "tg", reason: "другой повод" });
        })
    );

    await expect(startRewrite("d-a", NOW)).resolves.toEqual({ ok: true });
    await expect(startRewrite("d-a", NOW)).resolves.toEqual({ ok: true });
    expect(await card()).toMatchObject({ rewriting: true, text: "Салом, МРТ доред?" });

    finish();
    await settle();
    expect(draft).toHaveBeenCalledTimes(1);
    expect(draft.mock.calls[0][0]).toMatchObject({ previous: "Салом, МРТ доред?" });
    expect(await card()).toMatchObject({ rewriting: false, text: "Нав", reason: "другой повод" });
  });

  it("keeps the old draft and says why when the AI would not write or does not answer", async () => {
    draft.mockResolvedValueOnce({ action: "skip", reason: "отказался" });
    await startRewrite("d-a", NOW);
    await settle();
    expect(await card()).toMatchObject({ text: "Салом, МРТ доред?", note: expect.stringContaining("отказался") });

    draft.mockRejectedValueOnce(new Error("429"));
    await startRewrite("d-a", NOW);
    await settle();
    expect(await card()).toMatchObject({ rewriting: false, note: expect.stringContaining("ИИ сейчас не отвечает") });
  });

  it("does not get stuck on «переписываю» when the database fails", async () => {
    const store = jest.requireMock("@/lib/reactivation-store");
    store.listReactivations.mockRejectedValueOnce(new Error("db"));
    await expect(startRewrite("d-a", NOW)).rejects.toThrow("db");
    expect(await card()).toMatchObject({ rewriting: false });
  });

  it("refuses a stale draft straight away", async () => {
    state.messages.push({ id: "new", leadId: "a", from: "patient", text: "я тут", at: at(60) });
    await expect(startRewrite("d-a", NOW)).resolves.toMatchObject({ ok: false, status: 409 });
    expect(draft).not.toHaveBeenCalled();
  });
});

describe("sendReactivation", () => {
  beforeEach(() => {
    addLead("a", { aiPaused: true });
    addDraft("a");
  });

  it("saves the message before sending and hands the chat to the AI", async () => {
    send.mockImplementation(async () => {
      expect(state.messages.some((m) => m.from === "ai")).toBe(true);
    });

    await expect(sendReactivation("d-a", input, NOW)).resolves.toEqual({ ok: true });

    expect(send).toHaveBeenCalledWith("992900000000", input.text);
    expect(state.leads[0].aiPaused).toBe(false);
    expect(state.records[0]).toMatchObject({ status: "sent", stageAtSend: "first_contact", aiContinues: true });
  });

  it("keeps the AI paused when asked to", async () => {
    await sendReactivation("d-a", { ...input, aiContinues: false }, NOW);
    expect(state.leads[0].aiPaused).toBe(true);
  });

  it("pauses the AI on a lead that has no pause flag yet", async () => {
    state.leads[0].aiPaused = undefined as unknown as boolean;
    await sendReactivation("d-a", { ...input, aiContinues: false }, NOW);
    expect(state.leads[0].aiPaused).toBe(true);
  });

  it("sends only once on a double click", async () => {
    const results = await Promise.all([sendReactivation("d-a", input, NOW), sendReactivation("d-a", input, NOW)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
  });

  it("refuses outside 12–17 Dushanbe", async () => {
    const evening = new Date("2026-12-27T14:00:00.000Z");
    await expect(sendReactivation("d-a", input, evening)).resolves.toMatchObject({ ok: false, status: 409 });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps 45 seconds between messages", async () => {
    addDraft("other", { status: "sent", sentAt: at(20) });
    const result = await sendReactivation("d-a", input, NOW);
    expect(result).toMatchObject({ ok: false, status: 429, error: expect.stringContaining("25") });
  });

  it("stops at 15 messages a day", async () => {
    for (let i = 0; i < 15; i++) addDraft(`s${i}`, { status: "sent", sentAt: at(3600 + i) });
    await expect(sendReactivation("d-a", input, NOW)).resolves.toMatchObject({ ok: false, status: 429 });
  });

  it("refuses a draft made stale by a newer message", async () => {
    state.messages.push({ id: "new", leadId: "a", from: "patient", text: "я тут", at: at(60) });
    const result = await sendReactivation("d-a", input, NOW);
    expect(result).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/устарел/) });
    expect(state.records[0].status).toBe("stale");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the draft when WhatsApp does not deliver", async () => {
    send.mockRejectedValue(new Error("Connection Closed"));
    await expect(sendReactivation("d-a", input, NOW)).resolves.toMatchObject({ ok: false, status: 502 });
    expect(state.records[0]).toMatchObject({ status: "draft" });
    expect(state.records[0].sentAt).toBeUndefined();
    expect(state.leads[0].aiPaused).toBe(true);
    expect(db.markMessageDeliveryFailed).toHaveBeenCalled();
  });
});

describe("board and replies", () => {
  it("hides a stale draft and shows the recent chat", async () => {
    addLead("a");
    addLead("b");
    addDraft("a");
    addDraft("b");
    state.messages.push({ id: "n", leadId: "b", from: "coordinator", text: "позвонил", at: at(60) });

    const board = await getBoard(NOW);
    expect(board.drafts.map((d) => d.leadId)).toEqual(["a"]);
    expect(board.drafts[0]).toMatchObject({ silentDays: 20, aiContinues: true });
    expect(board.drafts[0].recent).toEqual([{ from: "patient", text: "салом", at: daysAgo(20) }]);
    expect(board.window.open).toBe(true);
  });

  it("does not overwrite a message sent while the board was loading", async () => {
    addLead("a");
    addDraft("a");
    const store = jest.requireMock("@/lib/reactivation-store");
    store.getMessagesByLeadIds.mockImplementationOnce(async () => {
      // Пока доска читала переписку, черновик успели отправить.
      Object.assign(state.records[0], { status: "sent", sentAt: NOW.toISOString() });
      return new Map([["a", [{ id: "x", leadId: "a", from: "ai", text: "Салом", at: NOW.toISOString() }]]]);
    });
    await getBoard(NOW);
    expect(state.records[0].status).toBe("sent");
  });

  it("excludes a lead forever", async () => {
    addLead("a");
    addDraft("a");
    await dismissForever("a");
    const board = await getBoard(NOW);
    expect(board.drafts).toEqual([]);
    expect(board.optedOut).toEqual([{ leadId: "a", name: "Лид a" }]);
    await expect(generateDrafts(NOW)).resolves.toMatchObject({ created: 0 });
  });

  it("notifies once when the lead answers", async () => {
    addLead("a");
    addDraft("a", { status: "sent", sentAt: daysAgo(1) });
    await handlePatientReply(state.leads[0]);
    await handlePatientReply(state.leads[0]);
    expect(notifyCoordinator).toHaveBeenCalledTimes(1);
    expect(state.records[0].repliedAt).toBeDefined();
  });
});

describe("promo", () => {
  // Акция идёт с 29 декабря: в этом блоке «сегодня» — 30-е, 14:00 в Душанбе.
  const NOW = new Date("2026-12-30T09:00:00.000Z");
  const promos = () => state.records.filter((r) => r.campaign === "promo");
  const after = new Date("2027-02-01T09:00:00.000Z");

  it("puts the ready text for every lead with an estimate, at once and without the AI", async () => {
    addLead("a", { stage: "estimate_sent" });
    addLead("b", { stage: "awaiting_decision" });
    addLead("c");
    expect(await preparePromo(NOW)).toEqual({ ok: true, created: 2 });
    expect(promos().map((r) => [r.leadId, r.status, r.reason])).toEqual([
      ["a", "draft", "смета отправлена"],
      ["b", "draft", "ждём решения"],
    ]);
    expect(promos()[0]).toMatchObject({ text: PROMO_TEXTS.tg, language: "tg", basedOnMessageAt: daysAgo(20) });
    expect(draft).not.toHaveBeenCalled();
  });

  it("replaces the return draft of the lead and does not write twice", async () => {
    addLead("a", { stage: "estimate_sent" });
    const old = addDraft("a");
    expect(await preparePromo(NOW)).toEqual({ ok: true, created: 1 });
    expect(old.status).toBe("stale");
    expect(await preparePromo(NOW)).toEqual({ ok: true, created: 0 });
    expect(promos()).toHaveLength(1);
  });

  it("writes to a lead once: nothing new after the offer was sent", async () => {
    addLead("a", { stage: "estimate_sent" });
    addDraft("a", { status: "sent", sentAt: at(3600), campaign: "promo" });
    expect(await preparePromo(NOW)).toEqual({ ok: true, created: 0 });
    expect((await addToPromo("a", NOW)).ok).toBe(false);
  });

  it("takes the language the AI wrote to this lead before", async () => {
    addLead("a", { stage: "estimate_sent" });
    addDraft("a", { status: "stale", language: "ru" });
    await preparePromo(NOW);
    expect(promos()[0].text).toBe(PROMO_TEXTS.ru);
  });

  it("does not use up the daily drafts of «Возврат»", async () => {
    for (let i = 0; i < 15; i++) addLead(`e${i}`, { stage: "estimate_sent" });
    await preparePromo(NOW);
    addLead("c");
    draft.mockResolvedValue({ action: "write", text: "Салом?", language: "tg", reason: "повод" });
    expect(await generateDrafts(NOW)).toMatchObject({ created: 1 });
    expect((await getBoard(NOW)).today.drafts).toBe(1);
  });

  it("adds any other open lead by hand, but not a closed one", async () => {
    addLead("c");
    addLead("x", { stage: "declined" });
    expect(await addToPromo("c", NOW)).toEqual({ ok: true });
    expect(promos()[0]).toMatchObject({ leadId: "c", reason: "добавлен вручную" });
    expect((await addToPromo("c", NOW)).ok).toBe(false);
    expect((await addToPromo("x", NOW)).ok).toBe(false);
    expect(promos()).toHaveLength(1);
  });

  it("shows who is ready and who else can be added", async () => {
    addLead("a", { stage: "estimate_sent" });
    addLead("c");
    expect((await getBoard(NOW)).promo).toEqual({
      active: true,
      ready: 1,
      sent: 0,
      others: [{ leadId: "c", name: "Лид c", stage: "first_contact" }],
    });
    await preparePromo(NOW);
    const board = await getBoard(NOW);
    expect(board.drafts[0]).toMatchObject({ campaign: "promo", aiContinues: true });
    expect(board.promo.ready).toBe(0);
  });

  it("sends through the usual limits and does not let the AI rewrite it", async () => {
    addLead("a", { stage: "estimate_sent" });
    await preparePromo(NOW);
    const [record] = promos();
    expect((await startRewrite(record.id, NOW)).ok).toBe(false);
    expect(await sendReactivation(record.id, { text: record.text, aiContinues: false }, NOW)).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith("992900000000", PROMO_TEXTS.tg);
    expect(state.leads[0].aiPaused).toBe(true);
    expect((await getBoard(NOW)).promo.sent).toBe(1);
  });

  it("skips a person who already heard of the offer, from the bot or from the coordinator", async () => {
    addLead("a", { stage: "estimate_sent" });
    addLead("c");
    for (const id of ["a", "c"]) {
      state.messages.push({ id: `t-${id}`, leadId: id, from: "ai", text: BOT_PROMO_TEXTS.tg, at: daysAgo(19) });
    }
    expect(await preparePromo(NOW)).toEqual({ ok: true, created: 0 });
    expect((await addToPromo("c", NOW)).ok).toBe(false);
    expect((await getBoard(NOW)).promo).toMatchObject({ ready: 0, others: [] });
  });

  it("is over after 31 January", async () => {
    addLead("a", { stage: "estimate_sent" });
    await preparePromo(NOW);
    const [record] = promos();
    expect(await sendReactivation(record.id, { text: record.text, aiContinues: false }, after)).toMatchObject({
      ok: false,
      error: "Акция закончилась 31 января",
    });
    expect((await preparePromo(after)).ok).toBe(false);
    const board = await getBoard(after);
    expect(board.drafts).toEqual([]);
    expect(board.promo.active).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
