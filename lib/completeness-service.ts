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
  getMediaAssetsForLead,
  getMessages,
  saveCompletenessReport,
} from "@/lib/db";
import { buildDocumentsContext, prepareDossier } from "@/lib/dossier";
import { generateWithFallback } from "@/lib/gemini";
import { createLogger, newRequestId } from "@/lib/logger";
import { ensureTranscriptsForLead } from "@/lib/transcription";
import { buildConversationTranscript } from "@/lib/transcripts";

const log = createLogger("completeness");

/** Сколько самых свежих непрочитанных фото из чата прикладываем к запросу: остальное было бы слишком дорого. */
export const MAX_ATTACHED_PHOTOS = 8;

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

  const [messages, documents, profile, mediaAssets] = await Promise.all([
    getMessages(leadId),
    getDocuments(leadId),
    getDossierProfile(leadId),
    getMediaAssetsForLead(leadId),
  ]);
  if (messages.length === 0 && documents.length === 0) throw new NothingToCheckError();

  // Фото, уже разобранные в «Документах», идут текстом (перевод); остальные фото из чата — самими картинками.
  const readMediaIds = new Set(
    documents.filter((d) => d.status === "done" && d.mediaMessageId).map((d) => d.mediaMessageId as string)
  );
  const unreadPhotos = mediaAssets.filter((m) => m.kind === "image" && !readMediaIds.has(m.messageId));
  const attached = unreadPhotos.slice(-MAX_ATTACHED_PHOTOS);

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
    photosAttached: attached.length,
    photosSkipped: unreadPhotos.length - attached.length,
    transcript: buildConversationTranscript(messages),
  });

  const parts: Array<Record<string, unknown>> = [{ text: material }];
  for (const photo of attached) parts.push({ inlineData: { mimeType: photo.mimeType, data: photo.base64 } });
  const contents = [{ role: "user", parts }];

  logger.info("проверка полноты: отправка запроса", {
    leadId,
    trigger,
    messages: messages.length,
    documentsRead: dossier.sections.length + dossier.imaging.length,
    documentsPending: dossier.inProgress,
    photosAttached: attached.length,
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
        photosAttached: attached.length,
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

async function autoCheck(leadId: string): Promise<void> {
  const previous = await getCompletenessReport(leadId);
  if (previous) {
    const age = Date.now() - Date.parse(previous.generatedAt);
    if (Number.isFinite(age) && age < AUTO_COOLDOWN_MS) return;
  }
  try {
    await runCompletenessCheck(leadId, "handoff");
  } catch (err) {
    if (err instanceof NothingToCheckError || err instanceof LeadNotFoundError) return;
    throw err;
  }
}
