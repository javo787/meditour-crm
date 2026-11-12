const mockGenerate = jest.fn();
jest.mock("@/lib/gemini", () => ({ generateWithFallback: (...args: unknown[]) => mockGenerate(...args) }));
jest.mock("@/lib/logger", () => {
  const logger: Record<string, jest.Mock> = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  logger.child = jest.fn(() => logger);
  return { createLogger: () => logger, newRequestId: () => "req" };
});

import {
  FIX_SYSTEM_PROMPT,
  PlanFixError,
  applyEdits,
  buildFixUserMessage,
  describeWarningForModel,
  fixPlanContent,
  labelForPath,
  parseFixAnswer,
  parsePath,
  type FixEdit,
} from "./fix";
import { isAiFixable } from "./fix-shared";
import type { PlanContent, PlanWarning } from "./schema";
import { fictionalContent } from "./test-fixtures";

function content(): PlanContent {
  const c = fictionalContent();
  c.included = ["Консультации", "Анализы", "Все обследования, связанные с трансплантацией", "УЗИ"];
  c.letterIssues = [
    "Для госпиталя BLK в описании указан Дели, а в таблице стоимости — Гуруграм.",
    "В перечне включённых услуг ошибочно упомянуты обследования, связанные с трансплантацией.",
  ];
  return c;
}
const set = (path: string, value: string, reason = "исправлено"): FixEdit => ({ path, op: "set", value, reason });
const remove = (path: string, reason = "лишний пункт"): FixEdit => ({ path, op: "remove", reason });

describe("parsePath", () => {
  it("reads bracket and dot index styles", () => {
    expect(parsePath("clinics[1].doctor")).toEqual(["clinics", 1, "doctor"]);
    expect(parsePath("clinics.1.doctor")).toEqual(["clinics", 1, "doctor"]);
    expect(parsePath("costs.groups[0].rows[2].amount")).toEqual(["costs", "groups", 0, "rows", 2, "amount"]);
    expect(parsePath("included[3]")).toEqual(["included", 3]);
  });

  it("rejects anything that is not a plain path", () => {
    for (const bad of ["", "clinics[1", "clinics..doctor", "clinics[a]", "a b", "clinics[1].doctor;drop"]) {
      expect(parsePath(bad)).toBeNull();
    }
  });
});

describe("applyEdits", () => {
  it("replaces a text field and reports before, after and a readable label", () => {
    const c = content();
    const before = c.clinics[1].doctor;
    const r = applyEdits(c, [set("clinics[1].doctor", "Dr. Rajni Farmania — консультант-нефролог", "Врач взят из письма")]);
    expect(r.rejected).toEqual([]);
    expect(r.content.clinics[1].doctor).toBe("Dr. Rajni Farmania — консультант-нефролог");
    expect(r.applied).toEqual([
      expect.objectContaining({
        path: "clinics[1].doctor",
        before,
        after: "Dr. Rajni Farmania — консультант-нефролог",
        reason: "Врач взят из письма",
      }),
    ]);
    expect(r.applied[0].label).toContain(`«${c.clinics[1].shortName || c.clinics[1].name}»`);
    expect(r.applied[0].label).toContain("врач");
  });

  it("never mutates the original plan", () => {
    const c = content();
    const snapshot = JSON.stringify(c);
    applyEdits(c, [set("clinics[0].city", "Дели"), remove("included[0]")]);
    expect(JSON.stringify(c)).toBe(snapshot);
  });

  it("removes list items; several removals in one list use the original numbers", () => {
    const c = content();
    const r = applyEdits(c, [remove("included[0]"), remove("included[2]")]);
    expect(r.rejected).toEqual([]);
    expect(r.content.included).toEqual(["Анализы", "УЗИ"]);
    expect(r.applied.map((a) => a.before).sort()).toEqual(["Все обследования, связанные с трансплантацией", "Консультации"].sort());
    expect(r.applied.every((a) => a.after === "(удалено)")).toBe(true);
  });

  it("applies replacements before removals so the numbers in the edits stay valid", () => {
    const c = content();
    const r = applyEdits(c, [remove("included[1]"), set("included[3]", "УЗИ почек")]);
    expect(r.content.included).toEqual(["Консультации", "Все обследования, связанные с трансплантацией", "УЗИ почек"]);
  });

  it("removes a letter-issue note together with the fix it describes", () => {
    const c = content();
    const r = applyEdits(c, [remove("included[2]"), remove("letterIssues[1]")]);
    expect(r.content.included).not.toContain("Все обследования, связанные с трансплантацией");
    expect(r.content.letterIssues).toEqual([c.letterIssues[0]]);
  });

  it("can drop a price row but not a clinic or a whole price group", () => {
    const c = content();
    const rows = c.costs.groups[0].rows.length;
    expect(applyEdits(c, [remove("costs.groups[0].rows[0]")]).content.costs.groups[0].rows).toHaveLength(rows - 1);

    const noClinic = applyEdits(c, [remove("clinics[0]")]);
    expect(noClinic.content.clinics).toHaveLength(c.clinics.length);
    expect(noClinic.rejected[0].reason).toContain("нельзя");
    expect(applyEdits(c, [remove("costs.groups[0]")]).rejected).toHaveLength(1);
  });

  it("refuses ids, unknown fields, non-text targets and unreadable paths", () => {
    const c = content();
    const r = applyEdits(c, [
      set("clinics[0].id", "c9"),
      set("clinics[9].doctor", "x"),
      set("clinics[0]", "x"),
      set("nothing.here", "x"),
      set("clinics[0].doctor;", "x"),
    ]);
    expect(r.applied).toEqual([]);
    expect(r.rejected).toHaveLength(5);
    const byPath = Object.fromEntries(r.rejected.map((x) => [x.path, x.reason]));
    expect(byPath["clinics[0].id"]).toContain("нельзя");
    expect(byPath["clinics[9].doctor"]).toContain("нет");
    expect(byPath["clinics[0]"]).toContain("текстовые");
    expect(byPath["clinics[0].doctor;"]).toContain("не удалось разобрать");
    expect(r.content).toEqual(c);
  });

  it("rolls back a replacement that makes the plan invalid", () => {
    const c = content();
    const r = applyEdits(c, [set("patient.gender", "other"), set("clinics[0].doctor", "Dr. Anna Example")]);
    expect(r.content.patient.gender).toBe(c.patient.gender);
    expect(r.content.clinics[0].doctor).toBe("Dr. Anna Example");
    expect(r.rejected).toEqual([{ path: "patient.gender", reason: "новое значение не подходит под формат плана" }]);
    expect(r.applied).toHaveLength(1);
  });

  it("accepts a valid gender and skips a replacement that changes nothing", () => {
    const c = content();
    const r = applyEdits(c, [set("patient.gender", c.patient.gender === "male" ? "female" : "male"), set("clinics[0].city", c.clinics[0].city)]);
    expect(r.applied).toHaveLength(1);
    expect(r.applied[0].path).toBe("patient.gender");
    expect(r.rejected).toEqual([]);
  });

  it("needs a value for a replacement", () => {
    const r = applyEdits(content(), [{ path: "clinics[0].city", op: "set", reason: "x" }]);
    expect(r.rejected[0].reason).toContain("не указано");
  });
});

describe("labels", () => {
  it("names clinics and price rows the way the editor does", () => {
    const c = content();
    expect(labelForPath(c, ["clinics", 0, "city"])).toContain("город");
    const label = labelForPath(c, ["costs", "groups", 0, "rows", 0, "amount"]);
    expect(label.startsWith("Цены")).toBe(true);
    expect(label).toContain("сумма");
    expect(labelForPath(c, ["included", 2])).toBe("Что включено");
    expect(labelForPath(c, ["letterIssues", 0])).toBe("Пометка о письме");
  });
});

describe("what the model sees", () => {
  it("gives a letter-issue warning the path of its note in letterIssues", () => {
    const c = content();
    const w: PlanWarning = { code: "letter-issue", level: "warn", message: c.letterIssues[1] };
    expect(describeWarningForModel(w, c, 1)).toBe(`1. [letter-issue] ${c.letterIssues[1]} (поле: letterIssues[1])`);
  });

  it("includes the letter, the plan JSON and every warning", () => {
    const c = content();
    const warnings: PlanWarning[] = [
      { code: "clinic-doctor-mismatch", level: "warn", message: "У клиники «Manipal» в плане врач «A», а в письме — «B»", path: "clinics[1].doctor" },
    ];
    const text = buildFixUserMessage({ source: "THE LETTER", content: c, warnings });
    expect(text).toContain("THE LETTER");
    expect(text).toContain(JSON.stringify(c.clinics[0].name));
    expect(text).toContain("1. [clinic-doctor-mismatch]");
    expect(text).toContain("(поле: clinics[1].doctor)");
  });

  it("tells the model to leave contradictions to a human and never to invent facts", () => {
    expect(FIX_SYSTEM_PROMPT).toContain("выбор за человеком");
    expect(FIX_SYSTEM_PROMPT).toContain("Не добавляй фактов");
    expect(FIX_SYSTEM_PROMPT).toContain("Нельзя менять поля id");
  });
});

describe("parseFixAnswer", () => {
  it("reads a plain or fenced JSON answer", () => {
    const answer = { edits: [{ path: "clinics[0].city", op: "set", value: "Дели", reason: "Из письма" }], unresolved: [] };
    expect(parseFixAnswer(JSON.stringify(answer)).edits).toHaveLength(1);
    expect(parseFixAnswer("```json\n" + JSON.stringify(answer) + "\n```").edits[0].value).toBe("Дели");
  });

  it("throws a typed error for garbage", () => {
    expect(() => parseFixAnswer("не json")).toThrow(PlanFixError);
    expect(() => parseFixAnswer(JSON.stringify({ edits: [{ path: "x", op: "delete" }] }))).toThrow(PlanFixError);
  });
});

describe("fixPlanContent", () => {
  beforeEach(() => mockGenerate.mockReset());

  it("asks the model once with the fix prompt and JSON schema, then applies the edits", async () => {
    const c = content();
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({
        edits: [
          { path: "included[2]", op: "remove", reason: "Трансплантация не относится к этому случаю" },
          { path: "letterIssues[1]", op: "remove", reason: "Пометка больше не нужна" },
        ],
        unresolved: [{ message: "BLK: Дели или Гуруграм", reason: "Письмо называет два города — решает координатор" }],
      }),
      model: "m",
    });
    const warnings: PlanWarning[] = [{ code: "letter-issue", level: "warn", message: c.letterIssues[1] }];

    const r = await fixPlanContent({ content: c, source: "LETTER", warnings });

    expect(mockGenerate).toHaveBeenCalledTimes(1);
    const [contents, system, , options] = mockGenerate.mock.calls[0];
    expect(system).toBe(FIX_SYSTEM_PROMPT);
    expect(contents[0].parts[0].text).toContain("(поле: letterIssues[1])");
    expect(options.generationConfig).toMatchObject({ temperature: 0, responseMimeType: "application/json" });
    expect(options.generationConfig.responseSchema.required).toEqual(["edits", "unresolved"]);

    expect(r.content.included).toEqual(["Консультации", "Анализы", "УЗИ"]);
    expect(r.content.letterIssues).toEqual([c.letterIssues[0]]);
    expect(r.changes.map((x) => x.path).sort()).toEqual(["included[2]", "letterIssues[1]"]);
    expect(r.unresolved).toEqual([{ message: "BLK: Дели или Гуруграм", reason: "Письмо называет два города — решает координатор" }]);
  });

  it("adds refused edits to the unresolved list instead of dropping them silently", async () => {
    mockGenerate.mockResolvedValue({
      text: JSON.stringify({ edits: [{ path: "clinics[0].id", op: "set", value: "c9", reason: "x" }], unresolved: [] }),
      model: "m",
    });
    const r = await fixPlanContent({ content: content(), source: "L", warnings: [{ code: "letter-issue", level: "warn", message: "x" }] });
    expect(r.changes).toEqual([]);
    expect(r.unresolved[0]).toMatchObject({ message: "Правка поля clinics[0].id" });
  });

  it("throws when the model does not answer in the agreed format", async () => {
    mockGenerate.mockResolvedValue({ text: "Готово!", model: "m" });
    await expect(
      fixPlanContent({ content: content(), source: "L", warnings: [{ code: "letter-issue", level: "warn", message: "x" }] }),
    ).rejects.toBeInstanceOf(PlanFixError);
  });
});

describe("isAiFixable", () => {
  it("is true for content problems and false for ones that need a human decision", () => {
    for (const code of ["clinic-doctor-mismatch", "letter-doctor-missing", "doctor-not-in-letter", "letter-issue", "price-unknown-clinic", "contact-leak", "long-cell"]) {
      expect(isAiFixable({ code })).toBe(true);
    }
    for (const code of ["clinics-unverified", "flights-stale", "verified-month-missing", "name-mismatch", "patient-name-translit", "empty-section"]) {
      expect(isAiFixable({ code })).toBe(false);
    }
  });
});
