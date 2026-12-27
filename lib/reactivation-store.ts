// Хранение «Возврата»: коллекция Reactivations (черновики, пропуски, отправки).

import { ObjectId, type Collection } from "mongodb";

import { getDb } from "@/lib/mongodb";
import type { ChatMessage, Reactivation } from "@/lib/types";

type ReactivationDoc = Omit<Reactivation, "id" | "leadId"> & { _id: ObjectId; leadId: ObjectId };

async function collection(): Promise<Collection<ReactivationDoc>> {
  const db = await getDb();
  return db.collection<ReactivationDoc>("Reactivations");
}

function toReactivation({ _id, leadId, ...rest }: ReactivationDoc): Reactivation {
  return { id: _id.toString(), leadId: leadId.toString(), ...rest };
}

export async function listReactivations(): Promise<Reactivation[]> {
  const docs = await (await collection()).find({}).sort({ createdAt: 1 }).toArray();
  return docs.map(toReactivation);
}

export async function insertReactivation(record: Omit<Reactivation, "id">): Promise<Reactivation> {
  const doc = { ...record, _id: new ObjectId(), leadId: new ObjectId(record.leadId) };
  await (await collection()).insertOne(doc);
  return toReactivation(doc);
}

export async function patchReactivation(id: string, patch: Partial<Omit<Reactivation, "id" | "leadId">>): Promise<void> {
  if (!ObjectId.isValid(id)) return;
  await (await collection()).updateOne({ _id: new ObjectId(id) }, { $set: patch });
}

/** Списывает черновик, только пока он черновик: уже отправленное не перетираем. */
export async function markStale(id: string): Promise<void> {
  if (!ObjectId.isValid(id)) return;
  await (await collection()).updateOne({ _id: new ObjectId(id), status: "draft" }, { $set: { status: "stale" } });
}

/** Меняет текст черновика, только пока он не отправлен и не списан. */
export async function replaceDraft(
  id: string,
  patch: Pick<Reactivation, "text" | "reason" | "language">
): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false;
  const res = await (await collection()).updateOne({ _id: new ObjectId(id), status: "draft" }, { $set: patch });
  return res.matchedCount === 1;
}

/** Атомарно забирает черновик на отправку; false — его уже отправили или отменили. */
export async function claimDraft(id: string): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false;
  const res = await (await collection()).updateOne(
    { _id: new ObjectId(id), status: "draft" },
    { $set: { status: "sending" } }
  );
  return res.modifiedCount === 1;
}

/** Отмечает ответ пациента; true — только если было отправленное сообщение без ответа. */
export async function markReplied(leadId: string, repliedAt: string): Promise<boolean> {
  if (!ObjectId.isValid(leadId)) return false;
  const res = await (await collection()).updateMany(
    { leadId: new ObjectId(leadId), status: "sent", repliedAt: { $exists: false } },
    { $set: { repliedAt } }
  );
  return res.modifiedCount > 0;
}

/** Переписки нескольких лидов одним запросом (без медиа и служебных полей). */
export async function getMessagesByLeadIds(ids: string[]): Promise<Map<string, ChatMessage[]>> {
  const byLead = new Map<string, ChatMessage[]>(ids.map((id) => [id, []]));
  const db = await getDb();
  const docs = await db
    .collection("Messages")
    .find(
      { leadId: { $in: ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) } },
      { projection: { leadId: 1, from: 1, text: 1, at: 1, deliveryFailed: 1, transcript: 1, media: 1 } }
    )
    .sort({ at: 1 })
    .toArray();
  for (const doc of docs) {
    const leadId = doc.leadId.toString();
    byLead.get(leadId)?.push({
      id: doc._id.toString(),
      leadId,
      from: doc.from,
      text: doc.text,
      at: doc.at,
      deliveryFailed: doc.deliveryFailed,
      transcript: doc.transcript,
      media: doc.media,
    });
  }
  return byLead;
}
