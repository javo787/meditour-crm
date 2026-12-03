import { ObjectId } from "mongodb";

import { findLeadByPhone, findOrCreateLeadByPhone } from "./db";
import { getDb } from "@/lib/mongodb";

jest.mock("@/lib/mongodb", () => ({
  getDb: jest.fn(),
}));

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Doc = { _id: ObjectId; phone: string; createdAt: string; [key: string]: unknown };

/**
 * Коллекция Leads с задержкой на каждом обращении, как у настоящей базы по сети:
 * именно в этом окне два вебхука и успевали оба не найти лида.
 */
function fakeDb(initial: Doc[] = []) {
  const leads: Doc[] = [...initial];
  const calls = { findOne: [] as unknown[][], insertOne: 0 };
  const leadsCollection = {
    async findOne(filter: { phone?: string }, options?: { sort?: Record<string, 1 | -1> }) {
      calls.findOne.push([filter, options]);
      await pause(10);
      const matches = leads.filter((d) => d.phone === filter.phone);
      if (options?.sort?.createdAt === 1) {
        matches.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a._id.toString().localeCompare(b._id.toString()));
      }
      return matches[0] ?? null;
    },
    async insertOne(doc: Record<string, unknown>) {
      calls.insertOne++;
      await pause(10);
      const _id = new ObjectId();
      leads.push({ ...doc, _id } as Doc);
      return { insertedId: _id };
    },
  };
  const settingsCollection = { findOne: async () => null };
  (getDb as jest.Mock).mockResolvedValue({
    collection: (name: string) => (name === "Leads" ? leadsCollection : settingsCollection),
  });
  return { leads, calls };
}

const input = { name: "Контакт", stage: "new" as const, source: "WhatsApp" };

beforeEach(() => {
  jest.clearAllMocks();
});

describe("findOrCreateLeadByPhone", () => {
  it("два вебхука одного фото-альбома одновременно — один лид, а не два", async () => {
    const { leads, calls } = fakeDb();

    const [first, second] = await Promise.all([
      findOrCreateLeadByPhone("250123459470@lid", input),
      findOrCreateLeadByPhone("250123459470@lid", input),
    ]);

    expect(leads).toHaveLength(1);
    expect(calls.insertOne).toBe(1);
    expect(first.lead.id).toBe(second.lead.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
  });

  it("много одновременных сообщений одного номера — всё равно один лид", async () => {
    const { leads } = fakeDb();

    const results = await Promise.all(Array.from({ length: 8 }, () => findOrCreateLeadByPhone("992931234567", input)));

    expect(leads).toHaveLength(1);
    expect(new Set(results.map((r) => r.lead.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  it("разные номера не мешают друг другу и получают разных лидов", async () => {
    const { leads } = fakeDb();

    const [a, b] = await Promise.all([
      findOrCreateLeadByPhone("992931111111", input),
      findOrCreateLeadByPhone("992932222222", input),
    ]);

    expect(leads).toHaveLength(2);
    expect(a.lead.id).not.toBe(b.lead.id);
    expect(a.created && b.created).toBe(true);
  });

  it("существующий лид возвращается как есть, без создания", async () => {
    const existing: Doc = { _id: new ObjectId(), phone: "992931234567", createdAt: "2026-11-01T00:00:00.000Z", name: "Анвар", stage: "first_contact", aiPaused: true };
    const { leads, calls } = fakeDb([existing]);

    const result = await findOrCreateLeadByPhone("992931234567", input);

    expect(result.created).toBe(false);
    expect(result.lead.id).toBe(existing._id.toString());
    expect(result.lead.name).toBe("Анвар");
    expect(calls.insertOne).toBe(0);
    expect(leads).toHaveLength(1);
  });

  it("новый лид получает номер и поля из запроса", async () => {
    fakeDb();

    const { lead, created } = await findOrCreateLeadByPhone("992931234567", { name: "Мадина", stage: "new", source: "WhatsApp" });

    expect(created).toBe(true);
    expect(lead).toMatchObject({ phone: "992931234567", name: "Мадина", stage: "new", source: "WhatsApp", aiPaused: false });
  });

  it("сбой создания не оставляет очередь заблокированной: следующая попытка проходит", async () => {
    const db = fakeDb();
    const col = (await (getDb as jest.Mock)()).collection("Leads");
    const realInsert = col.insertOne.bind(col);
    let fail = true;
    col.insertOne = async (doc: Record<string, unknown>) => {
      if (fail) {
        fail = false;
        throw new Error("обрыв соединения");
      }
      return realInsert(doc);
    };

    await expect(findOrCreateLeadByPhone("992931234567", input)).rejects.toThrow("обрыв соединения");
    const retry = await findOrCreateLeadByPhone("992931234567", input);

    expect(retry.created).toBe(true);
    expect(db.leads).toHaveLength(1);
  });
});

describe("findLeadByPhone", () => {
  it("при дублях по номеру всегда берёт самого раннего лида", async () => {
    const older: Doc = { _id: new ObjectId(), phone: "250123459470@lid", createdAt: "2026-12-03T21:58:15.100Z", name: "A" };
    const newer: Doc = { _id: new ObjectId(), phone: "250123459470@lid", createdAt: "2026-12-03T21:58:15.200Z", name: "B" };
    const { calls } = fakeDb([newer, older]);

    const lead = await findLeadByPhone("250123459470@lid");

    expect(lead?.id).toBe(older._id.toString());
    expect(calls.findOne[0][1]).toEqual({ sort: { createdAt: 1, _id: 1 } });
  });
});
