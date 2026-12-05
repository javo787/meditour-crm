import type { DocumentStatus } from "@/lib/types";
import { getDocuments, getUnreadChatPhotoIds, importChatPhotosAsDocuments } from "@/lib/db";
import { kickDocumentQueue } from "@/lib/document-queue";

import {
  countDocumentsBeingRead,
  ensureChatPhotosRead,
  isBeingRead,
  READING_STALE_MS,
  readingNotice,
  unreadableDocumentsNote,
  waitForDocumentsRead,
} from "./chat-photos";

jest.mock("@/lib/db", () => ({
  getDocuments: jest.fn(),
  getUnreadChatPhotoIds: jest.fn(),
  importChatPhotosAsDocuments: jest.fn(),
}));
jest.mock("@/lib/document-queue", () => ({ kickDocumentQueue: jest.fn() }));

const NOW = Date.parse("2026-12-05T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const doc = (status: DocumentStatus, at = ago(60_000), extra: Record<string, unknown> = {}) => ({ status, at, include: true, ...extra });

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  (getDocuments as jest.Mock).mockResolvedValue([]);
  (getUnreadChatPhotoIds as jest.Mock).mockResolvedValue([]);
  (importChatPhotosAsDocuments as jest.Mock).mockResolvedValue({ added: 0, skipped: 0 });
});

afterEach(() => jest.restoreAllMocks());

describe("isBeingRead", () => {
  it("в очереди и в разборе — читается; готово и ошибка — нет", () => {
    expect(isBeingRead({ status: "pending", at: ago(1000) }, NOW)).toBe(true);
    expect(isBeingRead({ status: "processing", at: ago(1000) }, NOW)).toBe(true);
    expect(isBeingRead({ status: "done", at: ago(1000) }, NOW)).toBe(false);
    expect(isBeingRead({ status: "failed", at: ago(1000) }, NOW)).toBe(false);
    expect(isBeingRead({ status: "new", at: ago(1000) }, NOW)).toBe(false);
  });

  it("зависший давно документ не держит запрос врачам", () => {
    expect(isBeingRead({ status: "processing", at: ago(READING_STALE_MS - 1000) }, NOW)).toBe(true);
    expect(isBeingRead({ status: "processing", at: ago(READING_STALE_MS + 1000) }, NOW)).toBe(false);
  });

  it("если дату не разобрать — считаем, что читается: лучше подождать, чем прочитать дважды", () => {
    expect(isBeingRead({ status: "pending", at: "не дата" }, NOW)).toBe(true);
  });
});

describe("ensureChatPhotosRead", () => {
  it("если все фото уже в «Документах», ничего не импортирует и очередь не трогает", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doc("done")]);
    await expect(ensureChatPhotosRead("lead1")).resolves.toEqual({ queued: 0, reading: 0 });
    expect(importChatPhotosAsDocuments).not.toHaveBeenCalled();
    expect(kickDocumentQueue).not.toHaveBeenCalled();
  });

  it("непрочитанные фото импортирует, запускает очередь и сразу считает их читающимися", async () => {
    (getUnreadChatPhotoIds as jest.Mock).mockResolvedValue(["m1", "m2"]);
    (importChatPhotosAsDocuments as jest.Mock).mockResolvedValue({ added: 2, skipped: 0 });
    (getDocuments as jest.Mock).mockResolvedValue([doc("pending", ago(0)), doc("pending", ago(0)), doc("done")]);

    await expect(ensureChatPhotosRead("lead1")).resolves.toEqual({ queued: 2, reading: 2 });
    expect(importChatPhotosAsDocuments).toHaveBeenCalledWith("lead1");
    expect(kickDocumentQueue).toHaveBeenCalledTimes(1);
  });

  it("если импорт ничего не добавил (дубль), очередь не запускается", async () => {
    (getUnreadChatPhotoIds as jest.Mock).mockResolvedValue(["m1"]);
    (importChatPhotosAsDocuments as jest.Mock).mockResolvedValue({ added: 0, skipped: 1 });
    await ensureChatPhotosRead("lead1");
    expect(kickDocumentQueue).not.toHaveBeenCalled();
  });

  it("уже читающиеся документы считаются, даже если новых фото нет", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doc("processing"), doc("failed")]);
    await expect(ensureChatPhotosRead("lead1")).resolves.toEqual({ queued: 0, reading: 1 });
  });
});

describe("countDocumentsBeingRead", () => {
  it("считает только очередь и разбор, не старше срока", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([
      doc("pending"),
      doc("processing"),
      doc("processing", ago(READING_STALE_MS + 5000)),
      doc("done"),
    ]);
    await expect(countDocumentsBeingRead("lead1")).resolves.toBe(2);
  });
});

describe("waitForDocumentsRead", () => {
  it("если читать нечего — сразу 0, без ожидания", async () => {
    const sleep = jest.fn();
    await expect(waitForDocumentsRead("lead1", { sleep })).resolves.toBe(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("ждёт, пока документы разберутся", async () => {
    (getDocuments as jest.Mock)
      .mockResolvedValueOnce([doc("pending")])
      .mockResolvedValueOnce([doc("processing")])
      .mockResolvedValue([doc("done")]);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(waitForDocumentsRead("lead1", { sleep, intervalMs: 1000, timeoutMs: 10_000 })).resolves.toBe(0);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it("по таймауту выходит и сообщает, сколько ещё читается", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doc("pending"), doc("pending")]);
    const sleep = jest.fn().mockResolvedValue(undefined);

    await expect(waitForDocumentsRead("lead1", { sleep, intervalMs: 1000, timeoutMs: 3000 })).resolves.toBe(2);
    expect(sleep).toHaveBeenCalledTimes(3);
  });
});

describe("readingNotice", () => {
  it("если фото только что поставлены на чтение — говорит об этом и просит повторить позже", () => {
    const text = readingNotice({ queued: 3, reading: 3 });
    expect(text).toContain("которых ещё нет в «Документах»: 3");
    expect(text).toContain("отправьте сообщение ещё раз");
  });

  it("если документы уже читаются — просит дождаться «готово»", () => {
    const text = readingNotice({ queued: 0, reading: 2 });
    expect(text).toContain("Документы ещё читаются: 2");
    expect(text).toContain("«готово»");
  });

  it("не называет внутренние сервисы", () => {
    const text = readingNotice({ queued: 1, reading: 1 }) + readingNotice({ queued: 0, reading: 1 });
    expect(text).not.toMatch(/gemini|google|mongo|render|evolution|webhook/i);
  });
});

describe("unreadableDocumentsNote", () => {
  it("если читать не вышло у включённых документов — пометка со счётом", () => {
    const text = unreadableDocumentsNote([doc("failed"), doc("failed"), doc("done")]);
    expect(text).toContain("2 document file(s)");
    expect(text).toContain("Do not guess");
  });

  it("без сбоев и для исключённых из досье документов — пусто", () => {
    expect(unreadableDocumentsNote([doc("done"), doc("pending")])).toBe("");
    expect(unreadableDocumentsNote([doc("failed", ago(1000), { include: false })])).toBe("");
  });
});
