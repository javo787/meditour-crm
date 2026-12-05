import { createHash } from "crypto";
import { ObjectId } from "mongodb";

import { getMediaAssetsForLead, getUnreadChatPhotoIds } from "./db";
import { getDb } from "@/lib/mongodb";

jest.mock("@/lib/mongodb", () => ({
  getDb: jest.fn(),
}));

const leadId = new ObjectId();
const bytesA = Buffer.from("synthetic-photo-A");
const bytesB = Buffer.from("synthetic-photo-B");
const bytesC = Buffer.from("synthetic-photo-C");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

// Фотографии в базе — просто синтетические байты, никаких реальных данных.
const asset = (messageId: ObjectId, data: Buffer, kind: "image" | "audio" = "image") => ({
  messageId,
  leadId,
  kind,
  mimeType: kind === "image" ? "image/jpeg" : "audio/ogg",
  data: { buffer: data.buffer, byteOffset: data.byteOffset, length: data.length },
  at: "2026-12-05T08:00:00.000Z",
});

function setup(docs: Array<Record<string, unknown>>, assets: Array<ReturnType<typeof asset>>) {
  const mediaFind = jest.fn((filter: { kind?: string }) => {
    const rows = assets.filter((a) => !filter.kind || a.kind === filter.kind);
    return {
      sort: () => ({
        async *[Symbol.asyncIterator]() {
          for (const row of rows) yield row;
        },
        toArray: async () => rows.map((r) => ({ ...r, data: Buffer.from(r.data.buffer, r.data.byteOffset, r.data.length) })),
      }),
    };
  });
  const docsFind = jest.fn(() => ({ toArray: async () => docs }));
  const collection = jest.fn((name: string) => (name === "Documents" ? { find: docsFind } : { find: mediaFind }));
  (getDb as jest.Mock).mockResolvedValue({ collection });
  return { mediaFind, docsFind };
}

beforeEach(() => jest.clearAllMocks());

describe("getUnreadChatPhotoIds", () => {
  it("фото, которого нет в «Документах», считается непрочитанным", async () => {
    const m1 = new ObjectId();
    setup([], [asset(m1, bytesA)]);
    await expect(getUnreadChatPhotoIds(leadId.toString())).resolves.toEqual([m1.toString()]);
  });

  it("фото, уже импортированное из чата (по ссылке на сообщение), не считается — даже если ещё читается или не вышло", async () => {
    const m1 = new ObjectId();
    const m2 = new ObjectId();
    setup([{ mediaMessageId: m1, sha256: "x" }], [asset(m1, bytesA), asset(m2, bytesB)]);
    await expect(getUnreadChatPhotoIds(leadId.toString())).resolves.toEqual([m2.toString()]);
  });

  it("то же изображение, загруженное в документы вручную (совпал хэш), не читается второй раз", async () => {
    const m1 = new ObjectId();
    const m2 = new ObjectId();
    setup([{ sha256: sha(bytesA) }], [asset(m1, bytesA), asset(m2, bytesC)]);
    await expect(getUnreadChatPhotoIds(leadId.toString())).resolves.toEqual([m2.toString()]);
  });

  it("порядок — как в переписке, голосовые не берутся", async () => {
    const m1 = new ObjectId();
    const m2 = new ObjectId();
    const voice = new ObjectId();
    const { mediaFind } = setup([], [asset(m1, bytesA), asset(voice, bytesB, "audio"), asset(m2, bytesC)]);
    await expect(getUnreadChatPhotoIds(leadId.toString())).resolves.toEqual([m1.toString(), m2.toString()]);
    expect(mediaFind.mock.calls[0][0]).toMatchObject({ kind: "image" });
  });

  it("всё прочитано — пусто; невалидный id — пусто без обращения к базе", async () => {
    const m1 = new ObjectId();
    setup([{ mediaMessageId: m1, sha256: sha(bytesA) }], [asset(m1, bytesA)]);
    await expect(getUnreadChatPhotoIds(leadId.toString())).resolves.toEqual([]);

    (getDb as jest.Mock).mockClear();
    await expect(getUnreadChatPhotoIds("bad")).resolves.toEqual([]);
    expect(getDb).not.toHaveBeenCalled();
  });
});

describe("getMediaAssetsForLead", () => {
  it("с видом «audio» просит у базы только голосовые, картинки не поднимаются", async () => {
    const { mediaFind } = setup([], [asset(new ObjectId(), bytesA), asset(new ObjectId(), bytesB, "audio")]);
    const rows = await getMediaAssetsForLead(leadId.toString(), "audio");
    expect(mediaFind.mock.calls[0][0]).toMatchObject({ kind: "audio" });
    expect(rows.every((r) => r.kind === "audio")).toBe(true);
  });

  it("без вида — как раньше, всё", async () => {
    const { mediaFind } = setup([], [asset(new ObjectId(), bytesA)]);
    await getMediaAssetsForLead(leadId.toString());
    expect(mediaFind.mock.calls[0][0]).not.toHaveProperty("kind");
  });
});
