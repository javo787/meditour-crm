// Пайплайн синхронизирован с реальной таблицей координатора
// (Meditur-Учёт_лидов.xlsx, лист «Дашборд» → «По статусу») — это его
// фактический процесс на сегодня, более подробный, чем в исходном плане.
export type Stage =
  | "new"
  | "first_contact"
  | "consult_scheduled"
  | "consult_done"
  | "estimate_sent"
  | "awaiting_decision"
  | "won"
  | "declined";

export interface Anamnesis {
  age?: number;
  proceduresDone?: string[];
  summary?: string;
}

export interface Lead {
  id: string;
  name: string;
  phone: string;
  diagnosis: string;
  stage: Stage;
  assignee: string;
  nextTouch: string; // ISO date
  createdAt: string; // ISO date
  hospital?: string;
  aiPaused: boolean;
  anamnesis?: Anamnesis;
  // Поля из реальной таблицы координатора — отсутствовали в моке Этапа 2.
  source?: string; // Источник: WhatsApp, Instagram Direct, Комментарий к посту, ...
  campaign?: string; // Пост/реклама (тема) — привязка к контент-плану
  homeLocation?: string; // Город, страна проживания пациента
  declinedReason?: string; // Причина отказа
  notes?: string; // Свободные заметки координатора (не переписка с ИИ)
  // Для автоматической каденции follow-up после «Сметы» (см. lib/follow-up.ts)
  estimateSentAt?: string; // ISO — когда лид зашёл в estimate_sent
  followUpStep?: number; // 0 = ничего не отправлено, 1..4 = какой шаг каденции уже сделан
  // Свободные метки координатора — аналог лейблов в WhatsApp Business
  // («Несерьёзный», «Wanna go» и т.п.). Редактируются вручную.
  tags?: string[];
  // Кто написал последним — обновляется автоматически при каждом addMessage
  // (см. lib/db.ts), НЕ патчится напрямую через updateLead. На этом строится
  // "ждёт ответа от нас / от пациента" — в отличие от tags, этому не нужно
  // и не должно быть ручного управления, иначе показатель быстро устареет.
  lastMessageFrom?: MessageSender;
  lastMessageAt?: string;
  // «Без ответа»: координатор закрыл лид, потому что пациент замолчал. Такой
  // лид не показывается в «Касаниях» и не попадает в счётчик. Сбрасывается
  // автоматически, когда пациент пишет снова (см. addMessage в lib/db.ts), и
  // когда координатор вручную назначает новую дату касания.
  noResponse?: boolean;
  // Задача «позвонить» после ответа клиники (см. lib/call-plan.ts). Срок звонка — это сам nextTouch
  // лида, а здесь только зачем звоним и какая это попытка.
  callPlan?: CallPlan;
  // «Не писать»: лид навсегда исключён из «Возврата» (см. lib/reactivation.ts).
  reactivationOptOut?: boolean;
}

export type ReactivationStatus = "draft" | "skipped" | "sending" | "sent" | "stale";

/** Черновик, пропуск или отправка сообщения замолчавшему лиду. */
export interface Reactivation {
  id: string;
  leadId: string;
  status: ReactivationStatus;
  createdAt: string;
  text: string;
  language?: "tg" | "uz" | "ru";
  /** Повод сообщения или причина пропуска — для координатора, по-русски. */
  reason: string;
  /** Время последнего сообщения в переписке, по которой сделан черновик. */
  basedOnMessageAt: string;
  sentAt?: string;
  repliedAt?: string;
  stageAtSend?: Stage;
  aiContinues?: boolean;
  /** Текст акции (lib/promo.ts): без ИИ и вне дневного лимита черновиков. */
  campaign?: "promo";
}

// Исходы звонка координатора: от них зависят следующий шаг, этап и дата следующего касания.
export type CallOutcome = "ready" | "thinking" | "needs_info" | "callback" | "no_answer" | "declined";

// after_estimate — первый звонок после отправки ответа клиники; followup — по итогам прошлого звонка;
// callback — пациент попросил перезвонить; retry — повтор после недозвона.
export type CallPurpose = "after_estimate" | "followup" | "callback" | "retry";

export interface CallPlan {
  purpose: CallPurpose;
  /** Какая это попытка в текущей серии (1 — первая; растёт только после недозвона). */
  attempt: number;
  /** Что сделать на этом звонке: «Вернуться с ответами на вопросы пациента». */
  note?: string;
  /** Когда план создан: им же помечается тема звонка и защита от двойной записи итога. */
  createdAt: string;
  /** Для какого значения nextTouch уже отправлено напоминание в Telegram. */
  remindedFor?: string;
}

export interface CallLog {
  id: string;
  leadId: string;
  at: string; // ISO datetime записи итога
  attempt: number;
  outcome: CallOutcome;
  summary: string;
  objections: string[];
  /** Назначенное следующее касание после этого звонка (нет — если лид закрыт). */
  nextTouch?: string;
  nextNote?: string;
}

export interface MessageTranscript {
  text: string;
  source: "ai" | "coordinator";
  model?: string;
  at: string;
}

export type MessageSender = "patient" | "ai" | "coordinator";

export interface ChatMessage {
  id: string;
  leadId: string;
  from: MessageSender;
  text: string;
  at: string; // ISO datetime
  // Лёгкий индикатор: тип и mimetype есть тут, сами байты — в отдельной
  // коллекции MediaAssets (см. lib/db.ts), чтобы getMessages() оставался
  // быстрым и не тянул бинарные данные там, где нужен только текст
  // (транскрипт для Medical Opinion Request, извлечение анамнеза и т.п.).
  media?: { kind: "image" | "audio"; mimeType: string };
  // true — сообщение сохранено в историю, но в WhatsApp не ушло (ошибка
  // отправки). Раньше такие ответы выглядели в переписке как доставленные,
  // и координатор не мог отличить "бот ответил" от "бот молча упал".
  deliveryFailed?: boolean;
  transcript?: MessageTranscript;
}

// Отдельный тред координатора с ассистентом подготовки Medical Opinion
// Request (Этап 4) — намеренно не смешан с ChatMessage/MessageSender выше,
// это внутренняя переписка с ИИ по документу, а не с пациентом в WhatsApp.
export type CaseAssistantRole = "user" | "assistant";

export interface CaseAssistantMessage {
  id: string;
  leadId: string;
  role: CaseAssistantRole;
  text: string;
  at: string; // ISO datetime
}

// Документы пациента для досье с переводом (см. lib/documents.ts,
// lib/document-queue.ts, lib/dossier-pdf.ts). Сами байты файла лежат в
// коллекции Documents и сюда не попадают — только метаданные и результат
// разбора, чтобы список не тянул мегабайты.
export type DocumentCategory = "report" | "imaging" | "other";
// new — файл сохранён, но разбор не запрошен (например, PDF из WhatsApp);
// pending — в очереди; processing — читает Gemini; done / failed — итог.
export type DocumentStatus = "new" | "pending" | "processing" | "done" | "failed";
export type DocumentSource = "upload" | "chat" | "whatsapp";

export interface PatientDocument {
  id: string;
  leadId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  source: DocumentSource;
  at: string; // ISO — когда файл добавлен
  status: DocumentStatus;
  attempts: number;
  error?: string;
  category?: DocumentCategory;
  title?: string;
  docDate?: string; // «12 Mar 2026», допускается «Mar 2026»
  sourceLanguage?: string;
  patientNameOnDoc?: string;
  originalText?: string;
  translationEn?: string;
  uncertain?: string[];
  warnings?: string[]; // для координатора, по-русски
  reviewed: boolean; // координатор проверил перевод
  include: boolean; // включать в PDF / контекст ассистента
  mediaMessageId?: string; // если файл взят из фото в переписке
  handwritten?: boolean; // основной текст написан от руки — самый рискованный случай
  patientDob?: string; // дата рождения, как прочитана на документе
  patientGender?: "Male" | "Female";
  // Многостраничный документ: страницы 2+ ссылаются на «главный» документ
  // (первая страница) и в PDF сливаются с ним в один раздел.
  mergedInto?: string;
  pageNo?: number;
}

// Данные титульной страницы досье; хранятся на лиде и подсказываются модели
// при разборе, чтобы имя во всех документах писалось одинаково.
export interface DossierProfile {
  name?: string;
  dob?: string;
  gender?: "Male" | "Female";
}
