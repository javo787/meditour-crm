// Проверка полноты информации по делу пациента перед отправкой индийским врачам.
//
// Чистая логика, без обращений к сети и базе: список пунктов, промпт и схема ответа для ИИ,
// разбор ответа, подсчёт готовности, сборка материала для запроса. Вызов ИИ и сохранение —
// в lib/completeness-service.ts.
//
// Идея: врач в Индии не может дать заключение, если в деле нет диагноза, истории с датами, свежих
// обследований, текущего состояния и цели пациента. Раньше координатор выяснял это вручную в чате
// с ИИ-помощником. Здесь ИИ только оценивает, что в материалах есть, а что нет, и подсказывает,
// что спросить у пациента; готовность и «можно ли отправлять» считает код, а не модель.

import { containsArabicScript } from "@/lib/humanize";

export type CompletenessStatus = "have" | "unclear" | "missing";
export type CompletenessLanguage = "tg" | "ru" | "uz";
export type CompletenessTrigger = "handoff" | "manual";

export interface CompletenessItem {
  id: string;
  label: string;
  status: CompletenessStatus;
  /** Без обязательных пунктов врачи не смогут дать заключение. */
  required: boolean;
  /** Откуда взято или чего не хватает; пишет модель, по-русски. */
  note?: string;
  /** base — общий пункт для всех дел; specific — добавлен ИИ под диагноз. */
  kind: "base" | "specific";
}

export interface CompletenessReport {
  items: CompletenessItem[];
  /** 0–100: обязательные пункты весят вдвое больше необязательных, «неясно» — половина. */
  score: number;
  /** Нет ни одного обязательного пункта со статусом «нет». */
  readyToSend: boolean;
  /** Названия обязательных пунктов со статусом «нет». */
  missingRequired: string[];
  /** Готовые сообщения пациенту на его языке (пусто, если спрашивать нечего). */
  patientQuestions: { language: CompletenessLanguage; messages: string[] };
  generatedAt: string;
  trigger: CompletenessTrigger;
  model?: string;
  /** На чём основана проверка — чтобы было видно, чего модель ещё не видела. */
  basis: { messages: number; documentsRead: number; documentsPending: number; photosAttached: number };
}

interface BaseItemDef {
  id: string;
  label: string;
  /** Что считается «есть» — это же уходит в промпт. */
  hint: string;
  required: boolean;
}

// Общий минимум — ровно то, что нужно для письма по шаблону Medical Opinion Request
// (lib/medical-opinion-prompt.ts): пациент, диагноз, история, свежие данные, вопросы к врачам.
export const BASE_ITEMS: readonly BaseItemDef[] = [
  { id: "age_sex", label: "Возраст и пол", hint: "age or date of birth, and sex", required: true },
  {
    id: "diagnosis",
    label: "Точный диагноз",
    hint: "the exact diagnosis as written by a doctor (with stage, histology, markers where they apply)",
    required: true,
  },
  {
    id: "history",
    label: "История болезни и прошлое лечение с датами",
    hint: "when it started, operations, chemo/radiation, medicines taken, each with dates",
    required: true,
  },
  {
    id: "recent_tests",
    label: "Свежие обследования и анализы",
    hint: "imaging, lab results and specialist exams that are not older than about 3 months",
    required: true,
  },
  {
    id: "current_state",
    label: "Текущее состояние",
    hint: "complaints and how the patient is doing now, as of recent days",
    required: true,
  },
  {
    id: "patient_goal",
    label: "Чего пациент ждёт от лечения",
    hint: "what the patient wants from treatment in India (e.g. cure, restore function, a second opinion)",
    required: true,
  },
  {
    id: "comorbidities",
    label: "Сопутствующие болезни, аллергии, лекарства",
    hint: "other illnesses, allergies and current medicines; an explicit 'none' from the patient counts as present",
    required: true,
  },
  {
    id: "documents",
    label: "Документы и снимки",
    hint: "discharge summaries, reports and the original images/scans that doctors will need",
    required: true,
  },
  {
    id: "logistics",
    label: "Откуда приедет, кто сопровождает, желаемые сроки",
    hint: "home city/country, who would travel along, preferred timing",
    required: false,
  },
];

const BASE_BY_ID = new Map(BASE_ITEMS.map((i) => [i.id, i]));

export const MAX_SPECIFIC_ITEMS = 5;
export const MAX_PATIENT_QUESTIONS = 3;
const MAX_NOTE_LENGTH = 200;
const MAX_LABEL_LENGTH = 120;
const MAX_QUESTION_LENGTH = 300;

const STATUSES: readonly CompletenessStatus[] = ["have", "unclear", "missing"];
const LANGUAGES: readonly CompletenessLanguage[] = ["tg", "ru", "uz"];

export const COMPLETENESS_SYSTEM_PROMPT = `You are the intake-completeness reviewer for Meditour HBG, a team that coordinates treatment in India for patients from Tajikistan, Uzbekistan and nearby countries. Before a case goes to Indian doctors the coordinator needs to know exactly what is still missing.

You receive the WhatsApp conversation with the patient, the translated medical documents (if any), photos that have not been read into documents yet (attached as images, if any), a few facts on file and today's date. Judge ONLY from this material. Never invent a fact, and do not mark an item as present because it is usual for such cases: find it in the material.

# Checklist
For each item return a status:
- have: the material states it clearly. Say where in "note" (for example "выписка от 19.11" or "написал пациент").
- unclear: it is only partly stated, the sources contradict each other, it is visible only on a photo you cannot read, or the document is still being read.
- missing: nothing about it in the material.
Documents that are still being read are not missing: use "unclear".

Base items (use these ids exactly):
${BASE_ITEMS.map((i) => `- ${i.id}: ${i.label} (${i.hint})`).join("\n")}

# Items specific to this case
Add 0 to ${MAX_SPECIFIC_ITEMS} items in "specificItems": what an Indian specialist for THIS diagnosis normally needs beyond the base list. Examples: for an eye injury - visual acuity of both eyes, eye pressure, B-scan, orbital CT; for cancer - histology and IHC, stage, PET-CT, previous chemotherapy and radiation. Mark required=true only when the doctors cannot give a meaningful opinion without it. If the diagnosis is not known yet, return none.

# Language of notes
"note" and "label" are for the coordinator: write them in Russian, at most 120 characters each, no markdown.

# Questions for the patient
"patientQuestions" are WhatsApp messages the coordinator can send to the patient, only about required items (base or specific) whose status is missing or unclear and that the patient can answer himself. Rules:
- At most ${MAX_PATIENT_QUESTIONS} messages, each one short question of at most 150 characters, written like a person typing in a chat.
- Language of the patient's own messages in the conversation: "tg" Tajik (Cyrillic, the way people text in Sughd/Khujand: simple and colloquial, with ӣ ӯ қ ғ ҳ ҷ), "ru" Russian (Cyrillic), "uz" Uzbek (Latin). Never Arabic or Persian script. If the patient has written nothing yet, use "tg".
- No markdown, no lists, no greeting or sign-off, no diagnosis, no medical advice, no promises about results, prices or timing.
- Ask for documents the patient can photograph or send; do not ask the patient to produce things only a clinic can provide.
- If nothing needs asking, return an empty array.

Return only the JSON object described by the response schema.`;

export const COMPLETENESS_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    patientLanguage: {
      type: "STRING",
      format: "enum",
      enum: [...LANGUAGES],
      description: "Language of the patient's own messages: tg Tajik, ru Russian, uz Uzbek.",
    },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING", format: "enum", enum: BASE_ITEMS.map((i) => i.id) },
          status: { type: "STRING", format: "enum", enum: [...STATUSES] },
          note: { type: "STRING", description: "Russian, at most 120 characters: where it was found or what is missing." },
        },
        required: ["id", "status", "note"],
        propertyOrdering: ["id", "status", "note"],
      },
    },
    specificItems: {
      type: "ARRAY",
      maxItems: MAX_SPECIFIC_ITEMS,
      items: {
        type: "OBJECT",
        properties: {
          label: { type: "STRING", description: "Russian, at most 120 characters." },
          status: { type: "STRING", format: "enum", enum: [...STATUSES] },
          required: { type: "BOOLEAN" },
          note: { type: "STRING", description: "Russian, at most 120 characters." },
        },
        required: ["label", "status", "required", "note"],
        propertyOrdering: ["label", "status", "required", "note"],
      },
    },
    patientQuestions: {
      type: "ARRAY",
      maxItems: MAX_PATIENT_QUESTIONS,
      items: { type: "STRING" },
    },
  },
  required: ["patientLanguage", "items", "specificItems", "patientQuestions"],
  propertyOrdering: ["patientLanguage", "items", "specificItems", "patientQuestions"],
};

export interface Assessment {
  patientLanguage: CompletenessLanguage;
  /** Статусы базовых пунктов, по одному на каждый из BASE_ITEMS (недостающие дополнены). */
  base: Array<{ id: string; status: CompletenessStatus; note?: string }>;
  specific: Array<{ label: string; status: CompletenessStatus; required: boolean; note?: string }>;
  patientQuestions: string[];
}

function asStatus(value: unknown): CompletenessStatus {
  return STATUSES.includes(value as CompletenessStatus) ? (value as CompletenessStatus) : "unclear";
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value
    .replace(/[*#`_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Разбирает ответ модели. Возвращает null, если это не JSON-объект: тогда вызывающий код
 * решает, повторять ли запрос. Всё, что модель вернула криво (лишний статус, пустая подпись),
 * чинится или отбрасывается, а не роняет проверку.
 */
export function parseAssessment(raw: string): Assessment | null {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  let data: unknown;
  try {
    data = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;

  const returned = new Map<string, { status: CompletenessStatus; note?: string }>();
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const id = typeof e.id === "string" ? e.id.trim() : "";
      if (!BASE_BY_ID.has(id) || returned.has(id)) continue;
      returned.set(id, { status: asStatus(e.status), note: cleanText(e.note, MAX_NOTE_LENGTH) || undefined });
    }
  }
  const base = BASE_ITEMS.map((def) => {
    const got = returned.get(def.id);
    // Модель пропустила пункт — не считаем его ни «есть», ни «нет».
    return got
      ? { id: def.id, status: got.status, note: got.note }
      : { id: def.id, status: "unclear" as const, note: "Модель не оценила этот пункт" };
  });

  const specific: Assessment["specific"] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.specificItems)) {
    for (const entry of obj.specificItems) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const label = cleanText(e.label, MAX_LABEL_LENGTH);
      const key = label.toLowerCase();
      if (!label || seen.has(key)) continue;
      seen.add(key);
      specific.push({
        label,
        status: asStatus(e.status),
        required: e.required === true,
        note: cleanText(e.note, MAX_NOTE_LENGTH) || undefined,
      });
      if (specific.length >= MAX_SPECIFIC_ITEMS) break;
    }
  }

  const patientLanguage = LANGUAGES.includes(obj.patientLanguage as CompletenessLanguage)
    ? (obj.patientLanguage as CompletenessLanguage)
    : "ru";

  const questions: string[] = [];
  if (Array.isArray(obj.patientQuestions)) {
    for (const q of obj.patientQuestions) {
      const text = cleanText(q, MAX_QUESTION_LENGTH);
      // Арабская графика в сообщении пациенту недопустима (таджикский пишется кириллицей).
      if (!text || containsArabicScript(text) || questions.includes(text)) continue;
      questions.push(text);
      if (questions.length >= MAX_PATIENT_QUESTIONS) break;
    }
  }

  return { patientLanguage, base, specific, patientQuestions: questions };
}

const STATUS_VALUE: Record<CompletenessStatus, number> = { have: 1, unclear: 0.5, missing: 0 };

export function scoreItems(items: Pick<CompletenessItem, "status" | "required">[]): number {
  let total = 0;
  let got = 0;
  for (const item of items) {
    const weight = item.required ? 2 : 1;
    total += weight;
    got += weight * STATUS_VALUE[item.status];
  }
  return total === 0 ? 0 : Math.round((100 * got) / total);
}

export interface ReportMeta {
  trigger: CompletenessTrigger;
  now: Date;
  model?: string;
  basis: CompletenessReport["basis"];
}

/** Собирает итоговый отчёт: готовность и список недостающего считает код, а не модель. */
export function buildReport(assessment: Assessment, meta: ReportMeta): CompletenessReport {
  const items: CompletenessItem[] = [
    ...assessment.base.map((b) => {
      const def = BASE_BY_ID.get(b.id) as BaseItemDef;
      return { id: def.id, label: def.label, status: b.status, required: def.required, note: b.note, kind: "base" as const };
    }),
    ...assessment.specific.map((s, i) => ({
      id: `specific-${i + 1}`,
      label: s.label,
      status: s.status,
      required: s.required,
      note: s.note,
      kind: "specific" as const,
    })),
  ];

  const missingRequired = items.filter((i) => i.required && i.status === "missing").map((i) => i.label);
  const needsAsking = items.some((i) => i.required && i.status !== "have");

  return {
    items,
    score: scoreItems(items),
    readyToSend: missingRequired.length === 0,
    missingRequired,
    // Спрашивать нечего, если все обязательные пункты закрыты: лишние вопросы пациенту не нужны.
    patientQuestions: {
      language: assessment.patientLanguage,
      messages: needsAsking ? assessment.patientQuestions : [],
    },
    generatedAt: meta.now.toISOString(),
    trigger: meta.trigger,
    model: meta.model,
    basis: meta.basis,
  };
}

export type ReadinessLevel = "ready" | "check" | "incomplete";

/** Для заголовка карточки: готово / можно отправлять, но есть неясное / не хватает обязательного. */
export function readinessLevel(report: Pick<CompletenessReport, "readyToSend" | "items">): ReadinessLevel {
  if (!report.readyToSend) return "incomplete";
  return report.items.some((i) => i.required && i.status === "unclear") ? "check" : "ready";
}

/** После проверки пришло новое сообщение пациента — отчёт мог устареть. */
export function isReportStale(report: Pick<CompletenessReport, "generatedAt">, lastMessageAt?: string): boolean {
  if (!lastMessageAt) return false;
  const reported = Date.parse(report.generatedAt);
  const last = Date.parse(lastMessageAt);
  return Number.isFinite(reported) && Number.isFinite(last) && last > reported;
}

export interface MaterialInput {
  /** YYYY-MM-DD — чтобы модель судила о «свежести» обследований. */
  today: string;
  age?: number;
  diagnosisOnFile?: string;
  homeLocation?: string;
  proceduresDone?: string[];
  dob?: string;
  gender?: string;
  /** Переводы документов (buildDocumentsContext), пусто если документов нет. */
  documentsText: string;
  documentsPending: number;
  photosAttached: number;
  /** Фото из чата, которые не вошли в запрос (берём только самые свежие). */
  photosSkipped: number;
  transcript: string;
}

/**
 * Текст запроса к модели. Имя и телефон пациента сюда намеренно не попадают: для оценки
 * полноты они не нужны.
 */
export function buildCompletenessMaterial(input: MaterialInput): string {
  const facts: string[] = [`Today: ${input.today}`];
  if (input.age) facts.push(`Age on file: ${input.age}`);
  if (input.dob) facts.push(`Date of birth on file: ${input.dob}`);
  if (input.gender) facts.push(`Sex on file: ${input.gender}`);
  if (input.diagnosisOnFile) facts.push(`Diagnosis on file: ${input.diagnosisOnFile}`);
  if (input.homeLocation) facts.push(`Home location: ${input.homeLocation}`);
  if (input.proceduresDone?.length) facts.push(`Procedures already done: ${input.proceduresDone.join(", ")}`);

  const parts: string[] = ["# FACTS ON FILE", facts.join("\n")];

  if (input.documentsText) parts.push(input.documentsText);
  else parts.push("# DOCUMENTS\nNo document has been read into the case file yet.");

  const notes: string[] = [];
  if (input.documentsPending > 0) {
    notes.push(`${input.documentsPending} document(s) are still being read and are not in the text above: mark items that depend on them as "unclear", not "missing".`);
  }
  if (input.photosAttached > 0) {
    notes.push(`${input.photosAttached} photo(s) from the chat are attached as images; they have not been read into documents yet, so read them yourself.`);
  }
  if (input.photosSkipped > 0) {
    notes.push(`${input.photosSkipped} older photo(s) from the chat are not attached: mark items that may be on them as "unclear".`);
  }
  if (notes.length > 0) parts.push(`# NOTES\n${notes.join("\n")}`);

  if (input.transcript) parts.push(input.transcript);
  else parts.push("# WHATSAPP CONVERSATION\nThe patient has not written anything yet.");

  return parts.join("\n\n");
}
