import { callPurposeLabel, objectionLabel, outcomeLabel } from "@/lib/call-plan";
import type { CallLog, CallPlan, Stage } from "@/lib/types";

// Тема звонка для координатора. Базовая версия собирается без ИИ из регламента («Медитур — Гид для
// координатора») и доступна всегда, мгновенно и бесплатно. ИИ один раз за звонок дополняет её тем,
// что известно из переписки этого пациента (язык, возражения, прошлые обещания). Чистые функции.

export type BriefLanguage = "tg" | "ru" | "uz";
export const BRIEF_LANGUAGES: BriefLanguage[] = ["tg", "ru", "uz"];
export const LANGUAGE_NAMES: Record<BriefLanguage, string> = { tg: "таджикский", ru: "русский", uz: "узбекский" };

export interface CallBrief {
  goal: string;
  opening: string;
  openingLanguage?: BriefLanguage;
  topics: Array<{ title: string; points: string[] }>;
  questions: string[];
  cautions: string[];
  source: "base" | "ai";
  generatedAt: string;
  model?: string;
  /** Для какого плана (CallPlan.createdAt) собрана тема; устаревшую при новом плане не показываем. */
  planKey?: string;
}

const CAUTIONS = [
  "Цены называйте только из официального расчёта клиники; скидок не обещайте, а уточните и вернитесь.",
  "Диагноз не ваше мнение: «по заключению клиники…». Результат лечения и визовые льготы не обещайте.",
  "Паспорт просите, только когда пациент сам подтвердил, что хочет ехать.",
];

const QUESTIONS_FIRST = [
  "Получилось ли открыть и прочитать ответ клиники?",
  "Что для вас сейчас главное: лечение, цена, сроки или документы?",
  "С кем вы советуетесь по решению?",
  "Когда вам удобно, чтобы я позвонил(а) снова?",
];

const OBJECTION_ANSWERS = [
  "«Дорого»: не спорьте; коротко по фактам, что входит в стоимость (трансфер, сопровождение, переводы); работаем с клиниками напрямую, без наценок посредников.",
  "«Нужно подумать»: не давите; спросите, какой информации не хватает, и назовите конкретный день следующего звонка.",
  "«Посоветуюсь с семьёй»: поддержите; предложите прислать файл в удобном для пересылки виде и уточните день связи.",
  "«Сравниваю»: не критикуйте других; предложите сравнивать по фактам: заключение клиники, врач, госпиталь, а не только цена.",
];

function who(name?: string): string {
  const n = (name ?? "").trim();
  return n && n !== "—" && n.toLowerCase() !== "не назначен" ? n : "координатор Meditur HBG";
}

export interface BaseBriefContext {
  plan: Pick<CallPlan, "purpose" | "attempt" | "note">;
  coordinatorName?: string;
  lastCall?: Pick<CallLog, "outcome" | "summary" | "objections" | "nextNote">;
}

function recap(last?: BaseBriefContext["lastCall"]): string[] {
  if (!last) return [];
  const lines = [`Прошлый звонок: ${outcomeLabel(last.outcome).toLowerCase()}.`];
  if (last.summary) lines.push(`Записано: ${last.summary}`);
  if (last.objections.length > 0) lines.push(`Возражения: ${last.objections.map(objectionLabel).join(", ")}.`);
  if (last.nextNote) lines.push(`Договаривались: ${last.nextNote}.`);
  return lines;
}

/** Тема звонка по регламенту, без ИИ. Зависит от того, зачем звоним и что было в прошлый раз. */
export function buildBaseBrief(ctx: BaseBriefContext, now: Date = new Date()): CallBrief {
  const { plan, lastCall } = ctx;
  const base = { source: "base" as const, generatedAt: now.toISOString(), cautions: CAUTIONS };

  if (plan.purpose === "retry") {
    const third = plan.attempt >= 3;
    return {
      ...base,
      goal: "Дозвониться и договориться о времени разговора.",
      opening: `Здравствуйте! Это ${who(ctx.coordinatorName)}. Вам удобно сейчас говорить пару минут?`,
      topics: [
        {
          title: "Если ответил",
          points: ["Представьтесь и спросите, удобно ли говорить сейчас.", "Если неудобно, узнайте, когда перезвонить, и запишите время."],
        },
        {
          title: third ? "Не дозвонились в третий раз" : "Если не ответил",
          points: third
            ? ["Напишите в WhatsApp коротко: звонили по поводу лечения, когда удобно поговорить.", "Если и там тишина, уберите пациента из касаний."]
            : ["Оставьте короткое сообщение в WhatsApp: звонили, когда удобно перезвонить.", "Повторите звонок в другое время дня."],
        },
        ...(lastCall ? [{ title: "О чём был прошлый разговор", points: recap(lastCall) }] : []),
      ],
      questions: ["Когда вам удобно, чтобы я позвонил(а)?"],
    };
  }

  if (plan.purpose === "callback") {
    return {
      ...base,
      goal: "Перезвонить в согласованное время и продолжить разговор с того места, где остановились.",
      opening: `Здравствуйте! Это ${who(ctx.coordinatorName)}. Вы просили перезвонить: сейчас удобно говорить?`,
      topics: [
        ...(lastCall ? [{ title: "Напомните себе", points: recap(lastCall) }] : []),
        {
          title: "Продолжение разговора",
          points: ["Спросите, что изменилось и появились ли вопросы по ответу клиники.", "Выясните главное, что мешает решению: операция, стоимость, сроки или документы."],
        },
        { title: "Следующий шаг", points: ["Договоритесь о конкретном дне следующего контакта.", "Запишите итог в карточке сразу после звонка."] },
      ],
      questions: QUESTIONS_FIRST.slice(1),
    };
  }

  if (plan.purpose === "followup") {
    return {
      ...base,
      goal: plan.note ? `${plan.note}.` : "Вернуться к разговору по итогам прошлого звонка и продвинуть пациента к решению.",
      opening: `Здравствуйте! Это ${who(ctx.coordinatorName)} из Meditur HBG. Как и договаривались, звоню по вашему лечению: удобно говорить?`,
      topics: [
        ...(lastCall ? [{ title: "Что было в прошлый раз", points: recap(lastCall) }] : []),
        { title: "Что изменилось", points: ["Спросите, появилось ли решение и что обсудили дома.", "Если обещали ответы или файлы, отдайте их первым делом."] },
        { title: "Если возражения", points: OBJECTION_ANSWERS },
        {
          title: "Следующий шаг",
          points: ["Готов ехать: попросите паспорт (и сопровождающего), расскажите про приглашение и визу.", "Не готов: договоритесь о конкретном дне следующего контакта."],
        },
      ],
      questions: QUESTIONS_FIRST.slice(1),
    };
  }

  return {
    ...base,
    goal: "Убедиться, что пациент получил и понял ответ клиники, выяснить, что мешает решению, и договориться о следующем шаге.",
    opening: `Здравствуйте! Это ${who(ctx.coordinatorName)} из Meditur HBG. Вчера отправили вам ответ клиники по вашему лечению: удобно сейчас поговорить пару минут?`,
    topics: [
      {
        title: "Получил ли и понял ли ответ",
        points: [
          "Спросите, открылись ли файлы и всё ли понятно в заключении клиники.",
          "Не открылись: отправьте ещё раз в удобном виде (PDF или фото) прямо во время звонка.",
        ],
      },
      {
        title: "Что беспокоит больше всего",
        points: ["Один вопрос: операция, стоимость, сроки или документы?", "Слушайте, не перебивайте; запишите главное возражение дословно."],
      },
      { title: "Если возражения", points: OBJECTION_ANSWERS },
      {
        title: "Следующий шаг",
        points: [
          "Готов ехать: попросите паспорт (и сопровождающего) для приглашения клиники.",
          "Не готов: договоритесь о конкретном дне следующего контакта.",
          "Итог запишите в карточке сразу после звонка.",
        ],
      },
    ],
    questions: QUESTIONS_FIRST,
  };
}

// ── ИИ-версия ────────────────────────────────────────────────────────────────

export const BRIEF_SYSTEM_PROMPT = [
  "You prepare a short phone-call brief for a medical-tourism coordinator at Meditur HBG, which sends patients from Central Asia to hospitals in India.",
  "The coordinator is about to call the patient after the Indian clinic's answer was sent to the patient. Write the brief in Russian, except the opening line.",
  "Use ONLY the facts in the material. Never invent clinical facts, prices, dates or promises. If something is unknown, leave it out.",
  "Make it specific to this patient: refer to what the patient actually wrote or asked, concerns and objections already voiced, and anything promised in earlier calls.",
  "Keep it scannable on a tablet: goal one sentence; 2 to 5 topics in the order of the call, each with 1 to 4 short points; up to 5 questions; up to 4 cautions.",
  "The opening line is what the coordinator says first, in the language the patient writes in (tg Tajik in Cyrillic, ru Russian, uz Uzbek in Latin). It must be warm, short, and ask whether it is convenient to talk.",
  "Rules of the company: prices only from the clinic's official calculation for this patient, never estimated; no discounts promised; the diagnosis is the clinic's conclusion, never the coordinator's own opinion; no guarantees of results; no visa privileges promised; ask for the passport only after the patient says they want to go.",
  "If the patient has not replied for days, or earlier calls failed, keep the brief shorter and focus on re-establishing contact.",
  "Reply with JSON matching the schema.",
].join("\n");

export const BRIEF_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    language: { type: "STRING", format: "enum", enum: [...BRIEF_LANGUAGES], description: "Language of the patient's own messages and of the opening line." },
    goal: { type: "STRING", description: "Russian, one sentence, at most 200 characters." },
    opening: { type: "STRING", description: "What the coordinator says first, in the patient's language, at most 300 characters." },
    topics: {
      type: "ARRAY",
      maxItems: 5,
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING", description: "Russian, at most 80 characters." },
          points: { type: "ARRAY", maxItems: 4, items: { type: "STRING", description: "Russian, at most 220 characters." } },
        },
        required: ["title", "points"],
        propertyOrdering: ["title", "points"],
      },
    },
    questions: { type: "ARRAY", maxItems: 5, items: { type: "STRING", description: "Russian, at most 160 characters." } },
    cautions: { type: "ARRAY", maxItems: 4, items: { type: "STRING", description: "Russian, at most 160 characters." } },
  },
  required: ["language", "goal", "opening", "topics", "questions", "cautions"],
  propertyOrdering: ["language", "goal", "opening", "topics", "questions", "cautions"],
} as const;

export interface BriefMaterialInput {
  today: string;
  plan: Pick<CallPlan, "purpose" | "attempt" | "note">;
  stage: Stage;
  coordinatorName?: string;
  /** Сколько дней прошло с отправки ответа клиники. */
  daysSinceReply?: number;
  age?: number;
  diagnosis?: string;
  homeLocation?: string;
  proceduresDone?: string[];
  notes?: string;
  documentTitles: string[];
  previousCalls: Array<Pick<CallLog, "at" | "outcome" | "summary" | "objections" | "nextNote">>;
  /** Последние реплики переписки уже готовым текстом. */
  transcript: string;
}

const MAX_TRANSCRIPT_CHARS = 6000;

/** Материал для ИИ: компактно, без перевода документов целиком (звонок про решение, а не про медицину). */
export function buildBriefMaterial(input: BriefMaterialInput): string {
  const lines: string[] = ["# CALL", `Today: ${input.today}`, `Why we call: ${callPurposeLabel({ ...input.plan })} (attempt ${input.plan.attempt})`];
  if (input.plan.note) lines.push(`Planned goal of the call: ${input.plan.note}`);
  lines.push(`Funnel stage: ${input.stage}`);
  if (input.daysSinceReply !== undefined) lines.push(`Days since the clinic's answer was sent to the patient: ${input.daysSinceReply}`);
  if (input.coordinatorName) lines.push(`Coordinator: ${input.coordinatorName}`);

  const facts: string[] = [];
  if (input.age) facts.push(`age ${input.age}`);
  if (input.diagnosis) facts.push(`diagnosis on file: ${input.diagnosis}`);
  if (input.homeLocation) facts.push(`lives in: ${input.homeLocation}`);
  if (input.proceduresDone?.length) facts.push(`procedures already done: ${input.proceduresDone.join("; ")}`);
  if (facts.length > 0) lines.push("", "# PATIENT", facts.join("\n"));
  if (input.documentTitles.length > 0) lines.push(`Documents on file: ${input.documentTitles.slice(0, 8).join("; ")}`);
  if (input.notes?.trim()) lines.push("", "# COORDINATOR NOTES", input.notes.trim().slice(0, 600));

  if (input.previousCalls.length > 0) {
    lines.push("", "# EARLIER CALLS (oldest first)");
    for (const c of input.previousCalls) {
      const parts = [`${c.at.slice(0, 10)}: ${outcomeLabel(c.outcome)}`];
      if (c.summary) parts.push(`notes: ${c.summary.slice(0, 300)}`);
      if (c.objections.length > 0) parts.push(`objections: ${c.objections.map(objectionLabel).join(", ")}`);
      if (c.nextNote) parts.push(`agreed next: ${c.nextNote}`);
      lines.push(`- ${parts.join(" | ")}`);
    }
  }

  const transcript = input.transcript.trim();
  if (transcript) {
    const tail = transcript.length > MAX_TRANSCRIPT_CHARS ? `…${transcript.slice(-MAX_TRANSCRIPT_CHARS)}` : transcript;
    lines.push("", "# RECENT WHATSAPP CONVERSATION", tail);
  } else {
    lines.push("", "# RECENT WHATSAPP CONVERSATION", "(none)");
  }
  return lines.join("\n");
}

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function clipList(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => clip(v, maxLen)).filter(Boolean).slice(0, maxItems);
}

/** Разбирает ответ модели; null, если ответ непригоден (нет цели или ни одной темы). */
export function parseBrief(text: string, meta: { model?: string; now?: Date; planKey?: string } = {}): CallBrief | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }

  const goal = clip(raw.goal, 200);
  const topics = (Array.isArray(raw.topics) ? raw.topics : [])
    .map((t) => {
      const item = (t ?? {}) as Record<string, unknown>;
      return { title: clip(item.title, 80), points: clipList(item.points, 4, 220) };
    })
    .filter((t) => t.title && t.points.length > 0)
    .slice(0, 5);
  if (!goal || topics.length === 0) return null;

  const language = BRIEF_LANGUAGES.includes(raw.language as BriefLanguage) ? (raw.language as BriefLanguage) : undefined;
  return {
    goal,
    opening: clip(raw.opening, 300),
    ...(language ? { openingLanguage: language } : {}),
    topics,
    questions: clipList(raw.questions, 5, 160),
    // Правила компании показываем всегда: если модель их пропустила, базовые остаются.
    cautions: clipList(raw.cautions, 4, 160).length > 0 ? clipList(raw.cautions, 4, 160) : CAUTIONS,
    source: "ai",
    generatedAt: (meta.now ?? new Date()).toISOString(),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.planKey ? { planKey: meta.planKey } : {}),
  };
}
