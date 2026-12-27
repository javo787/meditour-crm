import * as db from "@/lib/db";
import { sendWhatsAppText } from "@/lib/evolution";
import { draftReactivation } from "@/lib/reactivation-draft";
import {
  dismissForever,
  generateBatch,
  getBoard,
  handlePatientReply,
  sendReactivation,
} from "@/lib/reactivation-service";
import { notifyCoordinator } from "@/lib/telegram-alerts";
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

jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: jest.fn() }));
jest.mock("@/lib/reactivation-draft", () => ({ draftReactivation: jest.fn() }));
jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: jest.fn() }));

const send = sendWhatsAppText as jest.Mock;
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
  send.mockResolvedValue(undefined);
  draft.mockResolvedValue({ action: "write", text: "Салом", language: "tg", reason: "повод" });
});

describe("generateBatch", () => {
  it("drafts three leads at a time and records skips", async () => {
    ["a", "b", "c", "d"].forEach((id) => addLead(id));
    draft.mockResolvedValueOnce({ action: "skip", reason: "отказ" });

    await expect(generateBatch(NOW)).resolves.toEqual({ created: 2, skipped: 1, done: false });
    expect(state.records.map((r) => r.status)).toEqual(["skipped", "draft", "draft"]);
    await expect(generateBatch(NOW)).resolves.toEqual({ created: 1, skipped: 0, done: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("stops at 15 drafts a day", async () => {
    Array.from({ length: 16 }, (_, i) => `l${i}`).forEach((id) => addLead(id));
    for (let i = 0; i < 6; i++) await generateBatch(NOW);
    expect(state.records).toHaveLength(15);
  });

  it("stops at 40 AI calls a day", async () => {
    Array.from({ length: 45 }, (_, i) => `l${i}`).forEach((id) => addLead(id));
    draft.mockResolvedValue({ action: "skip", reason: "нечего" });
    for (let i = 0; i < 16; i++) await generateBatch(NOW);
    expect(draft).toHaveBeenCalledTimes(40);
  });

  it("keeps what was made when the AI fails mid-batch", async () => {
    ["a", "b", "c"].forEach((id) => addLead(id));
    draft
      .mockResolvedValueOnce({ action: "write", text: "Салом", language: "tg", reason: "x" })
      .mockRejectedValueOnce(new Error("429 quota"));

    const result = await generateBatch(NOW);
    expect(result).toMatchObject({ created: 1, skipped: 0, done: true });
    expect(result.error).toMatch(/ИИ/);
    expect(state.records).toHaveLength(1);
  });
});

describe("daily limit", () => {
  it("says why nothing more is prepared", async () => {
    for (let i = 0; i < 15; i++) addDraft(`s${i}`, { status: "sent", sentAt: at(3600 + i) });
    addLead("a");
    const result = await generateBatch(NOW);
    expect(result).toMatchObject({ created: 0, done: true });
    expect(result.error).toMatch(/лимит/);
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
    await expect(generateBatch(NOW)).resolves.toMatchObject({ created: 0 });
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
