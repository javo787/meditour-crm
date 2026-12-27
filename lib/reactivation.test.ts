import { assessLead, reactivationStats, realMessages } from "@/lib/reactivation";
import type { ChatMessage, Lead, Reactivation } from "@/lib/types";

const NOW = new Date("2026-12-27T09:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const lead = (patch: Partial<Lead> = {}): Lead => ({
  id: "l1",
  name: "Пациент",
  phone: "992900000000",
  diagnosis: "Уточняется",
  stage: "first_contact",
  assignee: "—",
  nextTouch: daysAgo(30),
  createdAt: daysAgo(40),
  aiPaused: false,
  ...patch,
});

let seq = 0;
const msg = (from: ChatMessage["from"], ago: number, text = "салом", extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${seq++}`,
  leadId: "l1",
  from,
  text,
  at: daysAgo(ago),
  ...extra,
});

const record = (patch: Partial<Reactivation>): Reactivation => ({
  id: "r1",
  leadId: "l1",
  status: "sent",
  createdAt: daysAgo(20),
  text: "Салом",
  reason: "повод",
  basedOnMessageAt: daysAgo(21),
  ...patch,
});

const chat = [msg("patient", 20), msg("ai", 20)];

const why = (result: ReturnType<typeof assessLead>) => (result.eligible ? "" : result.why);

describe("realMessages", () => {
  it("drops system notes and undelivered messages", () => {
    const list = [
      msg("patient", 5, "салом"),
      msg("coordinator", 4, "— ИИ поставлен на паузу координатором —"),
      msg("ai", 3, "не дошло", { deliveryFailed: true }),
    ];
    expect(realMessages(list).map((m) => m.text)).toEqual(["салом"]);
  });
});

describe("assessLead", () => {
  it("takes a silent lead with a patient message", () => {
    const result = assessLead(lead(), chat, [], NOW);
    expect(result).toMatchObject({ eligible: true, silentDays: 20 });
  });

  it.each([
    ["won", lead({ stage: "won" })],
    ["declined", lead({ stage: "declined" })],
    ["opted out", lead({ reactivationOptOut: true })],
    ["personal tag", lead({ tags: ["Личный чат"] })],
    ["partner tag", lead({ tags: ["Партнёр"] })],
    ["test tag", lead({ tags: ["тест"] })],
  ])("skips %s", (_name, l) => {
    expect(assessLead(l, chat, [], NOW).eligible).toBe(false);
  });

  it("skips a chat where the patient never wrote", () => {
    expect(why(assessLead(lead(), [msg("coordinator", 20)], [], NOW))).toMatch(/не писал/);
  });

  it("waits for a planned call", () => {
    const l = lead({
      callPlan: { purpose: "followup", attempt: 1, note: "", createdAt: daysAgo(1) },
      nextTouch: daysAgo(-2),
    });
    expect(why(assessLead(l, chat, [], NOW))).toMatch(/звонок/);
  });

  it("requires 7 days of silence, 3 after the estimate", () => {
    const fresh = [msg("patient", 4), msg("ai", 4)];
    expect(assessLead(lead(), fresh, [], NOW).eligible).toBe(false);
    expect(assessLead(lead({ stage: "awaiting_decision" }), fresh, [], NOW).eligible).toBe(true);
  });

  it("stops after two unanswered attempts", () => {
    const records = [
      record({ id: "r1", sentAt: daysAgo(18) }),
      record({ id: "r2", sentAt: daysAgo(10) }),
    ];
    expect(why(assessLead(lead(), [msg("patient", 30), msg("ai", 10)], records, NOW))).toMatch(/без ответа/);
  });

  it("counts attempts anew after the patient answers", () => {
    const records = [
      record({ id: "r1", sentAt: daysAgo(40) }),
      record({ id: "r2", sentAt: daysAgo(30) }),
    ];
    expect(assessLead(lead(), [msg("patient", 12), msg("ai", 11)], records, NOW).eligible).toBe(true);
  });

  it("keeps a week between attempts", () => {
    const records = [record({ sentAt: daysAgo(5) })];
    const l = lead({ stage: "awaiting_decision" });
    expect(why(assessLead(l, [msg("patient", 10), msg("ai", 5)], records, NOW))).toMatch(/недел/);
  });

  it.each(["draft", "sending", "skipped"] as const)("does not redo a %s for the same chat state", (status) => {
    const records = [record({ status, basedOnMessageAt: chat[1].at, createdAt: daysAgo(1) })];
    expect(assessLead(lead(), chat, records, NOW).eligible).toBe(false);
  });

  it("looks again at a skipped lead after two weeks", () => {
    const records = [record({ status: "skipped", basedOnMessageAt: chat[1].at, createdAt: daysAgo(15), sentAt: undefined })];
    expect(assessLead(lead(), chat, records, NOW).eligible).toBe(true);
  });

  it("drafts again when the chat moved on since the skip", () => {
    const records = [record({ status: "skipped", basedOnMessageAt: daysAgo(30) })];
    expect(assessLead(lead(), chat, records, NOW).eligible).toBe(true);
  });

  it("ranks warm leads above cold ones", () => {
    const warm = assessLead(lead({ stage: "awaiting_decision" }), chat, [], NOW);
    const docs = assessLead(lead(), [msg("patient", 20, "📄 [документ: mri.pdf]"), msg("ai", 20)], [], NOW);
    const cold = assessLead(lead(), chat, [], NOW);
    const score = (r: typeof warm) => (r.eligible ? r.warmth : -1);
    expect(score(warm)).toBeGreaterThan(score(docs));
    expect(score(docs)).toBeGreaterThan(score(cold));
  });
});

describe("reactivationStats", () => {
  it("counts sent, replied and advanced", () => {
    const records = [
      record({ id: "a", leadId: "l1", sentAt: daysAgo(5), repliedAt: daysAgo(4), stageAtSend: "first_contact" }),
      record({ id: "b", leadId: "l2", sentAt: daysAgo(5), stageAtSend: "first_contact" }),
      record({ id: "c", leadId: "l3", status: "draft" }),
    ];
    const leads = new Map([
      ["l1", lead({ stage: "estimate_sent" })],
      ["l2", lead({ stage: "declined" })],
    ]);
    expect(reactivationStats(records, leads)).toEqual({ sent: 2, replied: 1, advanced: 1 });
  });
});
