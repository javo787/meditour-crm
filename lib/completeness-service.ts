// Запуск проверки полноты: собирает материал по делу, спрашивает ИИ, сохраняет отчёт.
// Чистая логика (пункты, разбор ответа, подсчёт) — в lib/completeness.ts.
import {
  buildCompletenessMaterial,
  buildReport,
  COMPLETENESS_RESPONSE_SCHEMA,
  COMPLETENESS_SYSTEM_PROMPT,
  parseAssessment,
  type CompletenessReport,
  type CompletenessTrigger,
} from "@/lib/completeness";
import {
  getCompletenessReport,
  getDocuments,
  getDossierProfile,
  getLead,
  getMessages,
  getUnreadChatPhotoIds,
  saveCompletenessReport,
} from "@/lib/db";
import { ensureChatPhotosRead, waitForDocumentsRead } from "@/lib/chat-photos";
import { buildDocumentsContext, prepareDossier } from "@/lib/dossier";
import { generateWithFallback } from "@/lib/gemini";
import { createLogger, newRequestId } from "@/lib/logger";
import { ensureTranscriptsForLead } from "@/lib/transcription";
import { buildConversationTranscript } from "@/lib/transcripts";

const log = createLogger("completeness");

/** Автопроверка при передаче координатору не повторяется чаще, чем раз в это время. */
export const AUTO_COOLDOWN_MS = 10 * 60 * 1000;

const MAX_ATTEMPTS = 2;

export class LeadNotFoundError extends Error {
  constructor() {
    super("Лид не найден");
  }
}

export class NothingToCheckError extends Error {
  constructor() {
    super("Переписки и документов пока нет — нечего проверять");
  }
}

// Один и тот же лид не проверяется дважды одновременно: второй вызов получает результат первого.
const inflight = new Map<string, Promise<CompletenessReport>>();

export function runCompletenessCheck(leadId: string, trigger: CompletenessTrigger): Promise<CompletenessReport> {
  const running = inflight.get(leadId);
  if (running) return running;
  const promise = doCheck(leadId, trigger).finally(() => inflight.delete(leadId));
  inflight.set(leadId, promise);
  return promise;
}

async function doCheck(leadId: string, trigger: CompletenessTrigger): Promise<CompletenessReport> {
  const requestId = newRequestId();
  const logger = log.child(requestId);

  const lead = await getLead(leadId);
  if (!lead) throw new LeadNotFoundError();

  // Расшифровки голосовых нужны модели как текст; их сбой проверку не останавливает.
  await ensureTranscriptsForLead(leadId).catch((err) =>
    logger.warn("не удалось расшифровать голосовые перед проверкой", { leadId, message: String(err) })
  );

  const [messages, documents, profile, unreadPhotoIds] = await Promise.all([
    getMessages(leadId),
    getDocuments(leadId),
    getDossierProfile(leadId),
    getUnreadChatPhotoIds(leadId),
  ]);
  if (messages.length === 0 && documents.length === 0) throw new NothingToCheckError();

  // Картинки модели не отправляем никогда: каждое фото ИИ читает один раз в «Документах», сюда идёт
  // только готовый перевод. Фото, до которых чтение ещё не дошло, лишь отмечаем в материале.
  const photosUnread = unreadPhotoIds.length;

  const dossier = prepareDossier(documents);
  const now = new Date();

  const material = buildCompletenessMaterial({
    today: now.toISOString().slice(0, 10),
    age: lead.anamnesis?.age,
    dob: profile.dob || undefined,
    gender: profile.gender,
    diagnosisOnFile: lead.diagnosis || undefined,
    homeLocation: lead.homeLocation,
    proceduresDone: lead.anamnesis?.proceduresDone,
    documentsText: buildDocumentsContext(documents),
    documentsPending: dossier.inProgress,
    photosUnread,
    transcript: buildConversationTranscript(messages),
  });

  const contents = [{ role: "user", parts: [{ text: material }] }];

  logger.info("проверка полноты: отправка запроса", {
    leadId,
    trigger,
    messages: messages.length,
    documentsRead: dossier.sections.length + dossier.imaging.length,
    documentsPending: dossier.inProgress,
    photosUnread,
  });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { text, model } = await generateWithFallback(contents, COMPLETENESS_SYSTEM_PROMPT, logger, {
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: COMPLETENESS_RESPONSE_SCHEMA,
        maxOutputTokens: 4000,
      },
      keepGenerationConfig: true,
    });

    const assessment = parseAssessment(text);
    if (!assessment) {
      // В журнал — только длина ответа: в нём медицинские данные пациента.
      logger.warn("проверка полноты: ответ модели не разобран", { leadId, attempt, model, replyLength: text.length });
      continue;
    }

    const report = buildReport(assessment, {
      trigger,
      now,
      model,
      basis: {
        messages: messages.length,
        documentsRead: dossier.sections.length + dossier.imaging.length,
        documentsPending: dossier.inProgress,
        photosUnread,
      },
    });
    await saveCompletenessReport(leadId, report);
    logger.info("проверка полноты: готово", {
      leadId,
      score: report.score,
      readyToSend: report.readyToSend,
      missingRequired: report.missingRequired.length,
      model,
    });
    return report;
  }

  throw new Error("Модель вернула ответ, который не удалось разобрать");
}

/**
 * Автопроверка при передаче диалога координатору. Не ждёт и не бросает исключений: пациент уже
 * получил ответ, а координатору проверка нужна как подсказка, а не как условие.
 */
export function startAutoCompletenessCheck(leadId: string): void {
  void autoCheck(leadId).catch((err) => {
    log.warn("автопроверка полноты не выполнена", { leadId, message: err instanceof Error ? err.message : String(err) });
  });
}

// Пока одна автопроверка ждёт, пока прочитаются документы, вторая для того же лида не начинается.
const autoRunning = new Set<string>();

async function autoCheck(leadId: string): Promise<void> {
  if (autoRunning.has(leadId)) return;
  autoRunning.add(leadId);
  try {
    const previous = await getCompletenessReport(leadId);
    if (previous) {
      const age = Date.now() - Date.parse(previous.generatedAt);
      if (Number.isFinite(age) && age < AUTO_COOLDOWN_MS) return;
    }

    // Фото из чата сначала читаются в «Документах» (один раз), и только потом идёт проверка по тексту:
    // иначе она отметила бы «нет» то, что пациент уже прислал снимком, и бот спросил бы это второй раз.
    try {
      const state = await ensureChatPhotosRead(leadId);
      if (state.reading > 0) {
        const stillReading = await waitForDocumentsRead(leadId);
        if (stillReading > 0) {
          log.warn("автопроверка полноты идёт, не дождавшись чтения всех документов", { leadId, stillReading });
        }
      }
    } catch (err) {
      log.warn("не удалось подготовить фото перед автопроверкой", { leadId, message: err instanceof Error ? err.message : String(err) });
    }

    try {
      await runCompletenessCheck(leadId, "handoff");
    } catch (err) {
      if (err instanceof NothingToCheckError || err instanceof LeadNotFoundError) return;
      throw err;
    }
  } finally {
    autoRunning.delete(leadId);
  }
}
