// «Каждое фото читается ИИ один раз».
//
// Фото из чата разбирается в «Документах» (перевод и данные), а дальше все остальные части
// сервиса — запрос врачам, PDF-досье, проверка полноты — берут готовый текст, а не читают
// картинку заново. Здесь — общая подготовка: поставить непрочитанные фото на чтение и
// узнать, идёт ли ещё разбор.
import { getDocuments, getUnreadChatPhotoIds, importChatPhotosAsDocuments } from "@/lib/db";
import { kickDocumentQueue } from "@/lib/document-queue";
import type { PatientDocument } from "@/lib/types";

/**
 * Документ старше этого срока в статусе «в очереди»/«разбирается» считаем зависшим и не ждём его:
 * очередь подбирает такие сама, но ждать ради них запрос врачам нельзя.
 */
export const READING_STALE_MS = 20 * 60 * 1000;

export function isBeingRead(doc: Pick<PatientDocument, "status" | "at">, now = Date.now()): boolean {
  if (doc.status !== "pending" && doc.status !== "processing") return false;
  const added = Date.parse(doc.at);
  return !Number.isFinite(added) || now - added < READING_STALE_MS;
}

export async function countDocumentsBeingRead(leadId: string): Promise<number> {
  const now = Date.now();
  return (await getDocuments(leadId)).filter((d) => isBeingRead(d, now)).length;
}

export interface ChatPhotosState {
  /** Фото из чата, которые только что поставлены на чтение (раньше их не было в «Документах»). */
  queued: number;
  /** Документов, которые сейчас читаются (включая только что поставленные). */
  reading: number;
}

/**
 * Ставит на чтение фото из чата, которых ещё нет в «Документах», и запускает очередь.
 * Само чтение идёт в фоне; здесь только состояние на сейчас.
 */
export async function ensureChatPhotosRead(leadId: string): Promise<ChatPhotosState> {
  let queued = 0;
  if ((await getUnreadChatPhotoIds(leadId)).length > 0) {
    queued = (await importChatPhotosAsDocuments(leadId)).added;
    if (queued > 0) kickDocumentQueue();
  }
  return { queued, reading: await countDocumentsBeingRead(leadId) };
}

export interface WaitOptions {
  intervalMs?: number;
  /** Сколько всего ждать; по истечении возвращаем, сколько документов всё ещё читается. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Ждёт, пока все документы лида разберутся. Возвращает, сколько читается к моменту выхода (0 — всё готово). */
export async function waitForDocumentsRead(leadId: string, options: WaitOptions = {}): Promise<number> {
  const { intervalMs = 5000, timeoutMs = 4 * 60 * 1000, sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms)) } = options;
  const maxChecks = Math.max(0, Math.ceil(timeoutMs / intervalMs));
  let reading = await countDocumentsBeingRead(leadId);
  for (let i = 0; i < maxChecks && reading > 0; i++) {
    await sleep(intervalMs);
    reading = await countDocumentsBeingRead(leadId);
  }
  return reading;
}

/** Что сказать координатору, пока фото из чата ещё читаются (сам запрос к ИИ в этот момент не уходит). */
export function readingNotice({ queued, reading }: ChatPhotosState): string {
  if (queued > 0) {
    return (
      `В переписке есть фото, которых ещё нет в «Документах»: ${queued}. Я поставил их на чтение. ` +
      "Каждое фото читается один раз, и готовый перевод идёт и в запрос врачам, и в PDF. " +
      "Когда у документов появится «готово», отправьте сообщение ещё раз."
    );
  }
  return (
    `Документы ещё читаются: ${reading}. Дождитесь «готово» в блоке «Документы» и отправьте сообщение ещё раз: ` +
    "так запрос соберётся по готовым переводам, а фото не придётся читать повторно."
  );
}

/**
 * Пометка для запроса врачам о документах, которые не удалось прочитать: раньше такие фото уходили в
 * запрос картинкой, теперь картинок там нет, и без пометки они бы пропали молча.
 */
export function unreadableDocumentsNote(docs: Array<Pick<PatientDocument, "status" | "include">>): string {
  const failed = docs.filter((d) => d.status === "failed" && d.include).length;
  if (failed === 0) return "";
  return (
    "# NOTE ABOUT DOCUMENTS\n" +
    `${failed} document file(s) from the patient could not be read automatically and are not in the text above. ` +
    "Do not guess what they contain; if they matter, tell the coordinator to read them again in the Documents block."
  );
}
