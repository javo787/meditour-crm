import { buildBaseBrief, buildBriefMaterial, parseBrief, BRIEF_RESPONSE_SCHEMA, BRIEF_SYSTEM_PROMPT } from "./call-brief";
import type { CallPlan } from "./types";

const NOW = new Date("2026-12-06T08:00:00.000Z");
const plan = (over: Partial<CallPlan> = {}): Pick<CallPlan, "purpose" | "attempt" | "note"> => ({ purpose: "after_estimate", attempt: 1, ...over });
const lastCall = { outcome: "thinking" as const, summary: "Обсудит с семьёй", objections: ["family", "price"], nextNote: "Узнать решение пациента" };

describe("buildBaseBrief", () => {
  it("первый звонок: цель, приветствие с именем координатора, темы по регламенту, вопросы и правила", () => {
    const b = buildBaseBrief({ plan: plan(), coordinatorName: "Джавохир" }, NOW);
    expect(b.source).toBe("base");
    expect(b.goal).toContain("получил и понял ответ клиники");
    expect(b.opening).toContain("Джавохир");
    expect(b.topics.map((t) => t.title)).toEqual(["Получил ли и понял ли ответ", "Что беспокоит больше всего", "Если возражения", "Следующий шаг"]);
    expect(b.topics.every((t) => t.points.length > 0)).toBe(true);
    expect(b.questions.length).toBeGreaterThanOrEqual(3);
    expect(b.cautions.join(" ")).toMatch(/официального расчёта/);
  });

  it("без назначенного ответственного приветствие не подставляет «не назначен»", () => {
    expect(buildBaseBrief({ plan: plan(), coordinatorName: "Не назначен" }, NOW).opening).toContain("координатор Meditur HBG");
    expect(buildBaseBrief({ plan: plan() }, NOW).opening).toContain("координатор Meditur HBG");
  });

  it("повторный звонок по итогам прошлого: напоминает, что записано и о чём договорились", () => {
    const b = buildBaseBrief({ plan: plan({ purpose: "followup", note: "Узнать решение пациента" }), lastCall }, NOW);
    expect(b.goal).toBe("Узнать решение пациента.");
    const recapTopic = b.topics.find((t) => t.title === "Что было в прошлый раз");
    expect(recapTopic?.points.join(" ")).toContain("Обсудит с семьёй");
    expect(recapTopic?.points.join(" ")).toContain("Решает семья, Дорого");
    expect(recapTopic?.points.join(" ")).toContain("Договаривались: Узнать решение пациента");
  });

  it("повтор после недозвона короткий; на третьей попытке советует WhatsApp", () => {
    const second = buildBaseBrief({ plan: plan({ purpose: "retry", attempt: 2 }) }, NOW);
    expect(second.topics.length).toBeLessThanOrEqual(3);
    expect(second.topics.map((t) => t.title)).toContain("Если не ответил");
    const third = buildBaseBrief({ plan: plan({ purpose: "retry", attempt: 3 }) }, NOW);
    expect(third.topics.map((t) => t.title)).toContain("Не дозвонились в третий раз");
    expect(JSON.stringify(third.topics)).toContain("WhatsApp");
  });

  it("перезвонить по просьбе: без прошлого звонка тоже работает", () => {
    const b = buildBaseBrief({ plan: plan({ purpose: "callback" }) }, NOW);
    expect(b.goal).toContain("Перезвонить");
    expect(b.topics.length).toBeGreaterThanOrEqual(2);
  });

  it("в тексте нет названий внутренних сервисов", () => {
    const all = [plan(), plan({ purpose: "followup" }), plan({ purpose: "callback" }), plan({ purpose: "retry", attempt: 3 })]
      .map((p) => JSON.stringify(buildBaseBrief({ plan: p, lastCall }, NOW)))
      .join(" ");
    expect(all).not.toMatch(/gemini|google|mongo|render|evolution|webhook/i);
  });
});

describe("buildBriefMaterial", () => {
  const base = {
    today: "2026-12-06",
    plan: plan({ note: "Убедиться, что получил" }),
    stage: "estimate_sent" as const,
    coordinatorName: "Джавохир",
    daysSinceReply: 1,
    age: 52,
    diagnosis: "тестовый диагноз",
    homeLocation: "Худжанд",
    proceduresDone: ["процедура А"],
    notes: "заметка координатора",
    documentTitles: ["Выписка", "МРТ"],
    previousCalls: [{ at: "2026-12-04T10:00:00.000Z", outcome: "no_answer" as const, summary: "", objections: [], nextNote: "Повторный звонок" }],
    transcript: "Patient: вопрос про цену",
  };

  it("собирает контекст звонка, факты, прошлые звонки и переписку", () => {
    const m = buildBriefMaterial(base);
    expect(m).toContain("Why we call: Позвонить после ответа клиники (attempt 1)");
    expect(m).toContain("Days since the clinic's answer was sent to the patient: 1");
    expect(m).toContain("age 52");
    expect(m).toContain("Documents on file: Выписка; МРТ");
    expect(m).toContain("- 2026-12-04: Не дозвонился | agreed next: Повторный звонок");
    expect(m).toContain("Patient: вопрос про цену");
    expect(m).toContain("заметка координатора");
  });

  it("переписку режет с конца: свежее важнее; пустую обозначает", () => {
    const long = "x".repeat(5000) + "КОНЕЦ" + "y".repeat(5000);
    const m = buildBriefMaterial({ ...base, transcript: long });
    expect(m).toContain("КОНЕЦ");
    expect(m.length).toBeLessThan(8000);
    expect(buildBriefMaterial({ ...base, transcript: "  " })).toContain("(none)");
  });

  it("перевод документов не включается: только названия", () => {
    expect(BRIEF_SYSTEM_PROMPT).toMatch(/Use ONLY the facts/);
    expect(buildBriefMaterial(base)).not.toMatch(/translation/i);
  });
});

describe("parseBrief", () => {
  const valid = {
    language: "tg",
    goal: "Узнать, что мешает решению",
    opening: "Салом! Ин Ҷавоҳир аз Meditur HBG.",
    topics: [{ title: "Цена", points: ["Спросить про бюджет", "Назвать, что входит"] }],
    questions: ["Что главное?"],
    cautions: ["Цены только из расчёта клиники"],
  };

  it("разбирает корректный ответ и помечает его как ИИ с ключом плана", () => {
    const b = parseBrief(JSON.stringify(valid), { model: "m1", now: NOW, planKey: "k1" });
    expect(b).toMatchObject({ source: "ai", openingLanguage: "tg", model: "m1", planKey: "k1", generatedAt: NOW.toISOString() });
    expect(b?.topics).toEqual(valid.topics);
  });

  it("терпит обёртку из текста и кодовых скобок", () => {
    expect(parseBrief("```json\n" + JSON.stringify(valid) + "\n```")).not.toBeNull();
  });

  it("режет длинное и лишнее, выбрасывает пустые темы", () => {
    const messy = {
      ...valid,
      goal: "ц".repeat(500),
      topics: [
        { title: "Пусто", points: [] },
        { title: "Много", points: ["1", "2", "3", "4", "5", "6"] },
        ...Array.from({ length: 8 }, (_, i) => ({ title: `Т${i}`, points: ["п"] })),
      ],
      questions: Array.from({ length: 9 }, (_, i) => `в${i}`),
    };
    const b = parseBrief(JSON.stringify(messy));
    expect(b?.goal.length).toBeLessThanOrEqual(200);
    expect(b?.topics.length).toBe(5);
    expect(b?.topics[0].points).toHaveLength(4);
    expect(b?.topics.find((t) => t.title === "Пусто")).toBeUndefined();
    expect(b?.questions).toHaveLength(5);
  });

  it("неизвестный язык приветствия отбрасывается; без правил подставляются базовые", () => {
    const b = parseBrief(JSON.stringify({ ...valid, language: "fr", cautions: [] }));
    expect(b?.openingLanguage).toBeUndefined();
    expect(b?.cautions.join(" ")).toMatch(/официального расчёта/);
  });

  it("мусор, пустая цель и ответ без тем — null", () => {
    expect(parseBrief("не json")).toBeNull();
    expect(parseBrief("{")).toBeNull();
    expect(parseBrief(JSON.stringify({ ...valid, goal: "" }))).toBeNull();
    expect(parseBrief(JSON.stringify({ ...valid, topics: [] }))).toBeNull();
  });

  it("схема требует все поля", () => {
    expect([...BRIEF_RESPONSE_SCHEMA.required]).toEqual(["language", "goal", "opening", "topics", "questions", "cautions"]);
  });
});
