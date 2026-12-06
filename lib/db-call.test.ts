import { ObjectId } from "mongodb";

import {
  addCallLog,
  getCallLogs,
  getLeadsWithDueCalls,
  getSavedCallBrief,
  markCallReminded,
  saveCallBrief,
  setCallPlan,
} from "./db";
import type { CallBrief } from "@/lib/call-brief";
import type { CallPlan } from "@/lib/types";
import { getDb } from "@/lib/mongodb";

jest.mock("@/lib/mongodb", () => ({ getDb: jest.fn() }));

const leadId = new ObjectId();
const PLAN: CallPlan = { purpose: "after_estimate", attempt: 1, createdAt: "2026-12-06T08:00:00.000Z" };

// Вымышленные данные: никаких реальных пациентов.
const leadDoc = (over: Record<string, unknown> = {}) => ({
  _id: leadId,
  name: "Тестовый Пациент",
  phone: "+992000000000",
  stage: "estimate_sent",
  nextTouch: "2026-12-06T18:59:59.999Z",
  ...over,
});

function setup() {
  const leads = {
    findOneAndUpdate: jest.fn(async (_f: unknown, _u: unknown, _o: unknown) => leadDoc({ callPlan: PLAN })),
    updateOne: jest.fn(async () => ({})),
    find: jest.fn((_f: unknown) => ({ sort: jest.fn(() => ({ toArray: async () => [leadDoc({ callPlan: PLAN })] })) })),
  };
  const insertedIds: ObjectId[] = [];
  const logs = {
    insertOne: jest.fn(async () => {
      const id = new ObjectId();
      insertedIds.push(id);
      return { insertedId: id };
    }),
    find: jest.fn((_f: unknown) => ({
      sort: jest.fn((_s: unknown) => ({
        limit: jest.fn((_n: number) => ({
          toArray: async () => [{ _id: new ObjectId(), leadId, at: "2026-12-06T09:00:00.000Z", attempt: 1, outcome: "thinking", summary: "ok", objections: [] }],
        })),
      })),
    })),
  };
  const briefs = {
    findOne: jest.fn(async (_f: unknown): Promise<unknown> => null),
    updateOne: jest.fn(async () => ({})),
  };
  const collection = jest.fn((name: string) => ({ Leads: leads, CallLogs: logs, CallBriefs: briefs })[name] ?? leads);
  (getDb as jest.Mock).mockResolvedValue({ collection });
  return { leads, logs, briefs, collection };
}

beforeEach(() => jest.clearAllMocks());

describe("setCallPlan", () => {
  it("сохраняет план через $set и возвращает лид", async () => {
    const { leads } = setup();
    const lead = await setCallPlan(leadId.toString(), PLAN);
    const [filter, update] = leads.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: leadId });
    expect(update).toEqual({ $set: { callPlan: PLAN } });
    expect(lead?.callPlan).toEqual(PLAN);
  });

  it("null убирает план через $unset", async () => {
    const { leads } = setup();
    await setCallPlan(leadId.toString(), null);
    expect(leads.findOneAndUpdate.mock.calls[0][1]).toEqual({ $unset: { callPlan: "" } });
  });

  it("с неверным id ничего не делает", async () => {
    const { leads } = setup();
    await expect(setCallPlan("not-an-id", PLAN)).resolves.toBeUndefined();
    expect(leads.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe("markCallReminded", () => {
  it("записывает дату касания, о которой напомнили, только если план есть", async () => {
    const { leads } = setup();
    await markCallReminded(leadId.toString(), "2026-12-06T18:59:59.999Z");
    expect(leads.updateOne).toHaveBeenCalledWith(
      { _id: leadId, callPlan: { $exists: true } },
      { $set: { "callPlan.remindedFor": "2026-12-06T18:59:59.999Z" } }
    );
  });
});

describe("getLeadsWithDueCalls", () => {
  it("берёт только активных лидов с планом и сроком не позже границы, самых давних первыми", async () => {
    const { leads } = setup();
    const cutoff = new Date("2026-12-06T18:59:59.999Z");
    const result = await getLeadsWithDueCalls(cutoff);
    expect(leads.find).toHaveBeenCalledWith({
      callPlan: { $exists: true },
      stage: { $nin: ["won", "declined"] },
      noResponse: { $ne: true },
      nextTouch: { $lte: cutoff.toISOString() },
    });
    expect(result).toHaveLength(1);
    expect(result[0].callPlan).toEqual(PLAN);
  });
});

describe("журнал звонков", () => {
  it("addCallLog хранит запись под id лида и возвращает её с id", async () => {
    const { logs } = setup();
    const entry = await addCallLog(leadId.toString(), {
      at: "2026-12-06T09:00:00.000Z",
      attempt: 2,
      outcome: "no_answer",
      summary: "",
      objections: [],
    });
    expect(logs.insertOne).toHaveBeenCalledTimes(1);
    expect(entry.leadId).toBe(leadId.toString());
    expect(entry.id).toMatch(/^[0-9a-f]{24}$/);
    expect(entry.outcome).toBe("no_answer");
  });

  it("getCallLogs берёт записи этого лида, новые первыми, с ограничением", async () => {
    const { logs } = setup();
    const result = await getCallLogs(leadId.toString(), 3);
    expect(logs.find).toHaveBeenCalledWith({ leadId });
    const sort = logs.find.mock.results[0].value.sort;
    expect(sort).toHaveBeenCalledWith({ at: -1 });
    expect(sort.mock.results[0].value.limit).toHaveBeenCalledWith(3);
    expect(result[0].id).toMatch(/^[0-9a-f]{24}$/);
    expect(result[0].leadId).toBe(leadId.toString());
  });

  it("getCallLogs с неверным id возвращает пусто без обращения к базе", async () => {
    const { logs } = setup();
    await expect(getCallLogs("bad")).resolves.toEqual([]);
    expect(logs.find).not.toHaveBeenCalled();
  });
});

describe("тема звонка в базе", () => {
  const BRIEF: CallBrief = {
    goal: "g",
    opening: "o",
    topics: [{ title: "t", points: ["p"] }],
    questions: [],
    cautions: [],
    source: "ai",
    generatedAt: "2026-12-06T09:00:00.000Z",
    planKey: PLAN.createdAt,
  };

  it("saveCallBrief пишет по id лида с заменой (upsert)", async () => {
    const { briefs } = setup();
    await saveCallBrief(leadId.toString(), BRIEF);
    expect(briefs.updateOne).toHaveBeenCalledWith({ _id: leadId }, { $set: { brief: BRIEF } }, { upsert: true });
  });

  it("getSavedCallBrief возвращает сохранённую тему или null", async () => {
    const { briefs } = setup();
    await expect(getSavedCallBrief(leadId.toString())).resolves.toBeNull();
    briefs.findOne.mockResolvedValueOnce({ _id: leadId, brief: BRIEF });
    await expect(getSavedCallBrief(leadId.toString())).resolves.toEqual(BRIEF);
    await expect(getSavedCallBrief("bad")).resolves.toBeNull();
  });
});
