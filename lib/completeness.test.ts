import {
  BASE_ITEMS,
  buildCompletenessMaterial,
  buildReport,
  COMPLETENESS_RESPONSE_SCHEMA,
  COMPLETENESS_SYSTEM_PROMPT,
  isReportStale,
  MAX_PATIENT_QUESTIONS,
  MAX_SPECIFIC_ITEMS,
  parseAssessment,
  readinessLevel,
  scoreItems,
  type Assessment,
  type CompletenessStatus,
} from "./completeness";

const NOW = new Date("2026-12-05T10:00:00.000Z");
const BASIS = { messages: 12, documentsRead: 2, documentsPending: 0, photosUnread: 0 };
const meta = { trigger: "manual" as const, now: NOW, model: "test-model", basis: BASIS };

// Выдуманные данные: настоящих пациентов в тестах нет.
function reply(overrides: Record<string, unknown> = {}, statuses: Partial<Record<string, CompletenessStatus>> = {}) {
  return JSON.stringify({
    patientLanguage: "tg",
    items: BASE_ITEMS.map((i) => ({ id: i.id, status: statuses[i.id] ?? "have", note: `есть: ${i.id}` })),
    specificItems: [],
    patientQuestions: [],
    ...overrides,
  });
}

function assessment(statuses: Partial<Record<string, CompletenessStatus>> = {}, extra: Partial<Assessment> = {}): Assessment {
  const parsed = parseAssessment(reply({}, statuses));
  if (!parsed) throw new Error("fixture must parse");
  return { ...parsed, ...extra };
}

describe("BASE_ITEMS", () => {
  it("идентификаторы уникальны, а необязательный пункт один: логистика", () => {
    const ids = BASE_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(BASE_ITEMS.filter((i) => !i.required).map((i) => i.id)).toEqual(["logistics"]);
  });

  it("промпт и схема ответа перечисляют те же пункты, что и код", () => {
    for (const item of BASE_ITEMS) {
      expect(COMPLETENESS_SYSTEM_PROMPT).toContain(item.id);
    }
    const idEnum = COMPLETENESS_RESPONSE_SCHEMA.properties.items.items.properties.id.enum;
    expect(idEnum).toEqual(BASE_ITEMS.map((i) => i.id));
  });

  it("промпт запрещает диагноз и обещания в сообщениях пациенту и арабскую графику", () => {
    expect(COMPLETENESS_SYSTEM_PROMPT).toMatch(/no diagnosis/i);
    expect(COMPLETENESS_SYSTEM_PROMPT).toMatch(/Never Arabic or Persian script/);
  });
});

describe("parseAssessment", () => {
  it("разбирает полный ответ", () => {
    const a = parseAssessment(
      reply(
        {
          specificItems: [{ label: "Острота зрения обоих глаз", status: "missing", required: true, note: "нет в документах" }],
          patientQuestions: ["Акси ҳуҷҷатҳоро фиристед?"],
        },
        { recent_tests: "missing" }
      )
    );
    expect(a?.patientLanguage).toBe("tg");
    expect(a?.base).toHaveLength(BASE_ITEMS.length);
    expect(a?.base.find((b) => b.id === "recent_tests")?.status).toBe("missing");
    expect(a?.specific).toEqual([
      { label: "Острота зрения обоих глаз", status: "missing", required: true, note: "нет в документах" },
    ]);
    expect(a?.patientQuestions).toEqual(["Акси ҳуҷҷатҳоро фиристед?"]);
  });

  it("снимает markdown-ограждение вокруг JSON", () => {
    expect(parseAssessment("```json\n" + reply() + "\n```")).not.toBeNull();
  });

  it("не JSON, массив и пустая строка — null, а не исключение", () => {
    for (const raw of ["", "просто текст", "[]", "null", "42", "{oops"]) {
      expect(parseAssessment(raw)).toBeNull();
    }
    expect(parseAssessment(undefined as unknown as string)).toBeNull();
  });

  it("пункт, который модель пропустила, получает «неясно», а не «есть» или «нет»", () => {
    const a = parseAssessment(JSON.stringify({ patientLanguage: "ru", items: [{ id: "diagnosis", status: "have", note: "в выписке" }], specificItems: [], patientQuestions: [] }));
    expect(a?.base).toHaveLength(BASE_ITEMS.length);
    expect(a?.base.find((b) => b.id === "diagnosis")?.status).toBe("have");
    for (const b of a?.base.filter((x) => x.id !== "diagnosis") ?? []) expect(b.status).toBe("unclear");
  });

  it("неизвестный статус становится «неясно», чужие и повторные идентификаторы отбрасываются", () => {
    const a = parseAssessment(
      JSON.stringify({
        patientLanguage: "ru",
        items: [
          { id: "diagnosis", status: "maybe", note: "x" },
          { id: "diagnosis", status: "have", note: "дубль" },
          { id: "unknown_item", status: "have", note: "чужой" },
        ],
        specificItems: [],
        patientQuestions: [],
      })
    );
    expect(a?.base.find((b) => b.id === "diagnosis")).toMatchObject({ status: "unclear", note: "x" });
    expect(a?.base).toHaveLength(BASE_ITEMS.length);
  });

  it("пункты под диагноз: пустые подписи и повторы отбрасываются, число ограничено, required — только настоящее true", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ label: `Пункт ${i}`, status: "missing", required: i === 0, note: "" }));
    const a = parseAssessment(
      reply({
        specificItems: [
          { label: "  ", status: "missing", required: true, note: "" },
          { label: "ПЭТ-КТ", status: "missing", required: "true", note: "" },
          { label: "пэт-кт", status: "have", required: true, note: "" },
          ...many,
        ],
      })
    );
    expect(a?.specific).toHaveLength(MAX_SPECIFIC_ITEMS);
    expect(a?.specific[0]).toMatchObject({ label: "ПЭТ-КТ", required: false });
    expect(a?.specific.some((s) => s.label.toLowerCase() === "пэт-кт" && s.required)).toBe(false);
  });

  it("убирает markdown и переносы из подписей и заметок и обрезает длинное", () => {
    const a = parseAssessment(
      reply({ specificItems: [{ label: "**КТ**\nорбиты", status: "missing", required: true, note: "x".repeat(500) }] })
    );
    expect(a?.specific[0].label).toBe("КТ орбиты");
    expect(a?.specific[0].note?.length).toBeLessThanOrEqual(200);
    expect(a?.specific[0].note?.endsWith("…")).toBe(true);
  });

  it("язык пациента: неизвестное значение заменяется русским", () => {
    expect(parseAssessment(reply({ patientLanguage: "fa" }))?.patientLanguage).toBe("ru");
    expect(parseAssessment(reply({ patientLanguage: "uz" }))?.patientLanguage).toBe("uz");
  });

  it("вопросы пациенту: чистятся, без повторов, не больше трёх, арабская графика отбрасывается", () => {
    const a = parseAssessment(
      reply({
        patientQuestions: [
          "  **Какой диагноз\nвам поставили?**  ",
          "Какой диагноз вам поставили?",
          "آیا عکس دارید؟",
          "",
          "Когда сделали последнее обследование?",
          "Принимаете ли вы лекарства?",
          "Есть ли аллергия?",
        ],
      })
    );
    expect(a?.patientQuestions).toEqual([
      "Какой диагноз вам поставили?",
      "Когда сделали последнее обследование?",
      "Принимаете ли вы лекарства?",
    ]);
    expect(a?.patientQuestions.length).toBeLessThanOrEqual(MAX_PATIENT_QUESTIONS);
  });
});

describe("scoreItems", () => {
  it("обязательные пункты весят вдвое больше, «неясно» — половина", () => {
    expect(scoreItems([{ status: "have", required: true }, { status: "missing", required: true }])).toBe(50);
    expect(scoreItems([{ status: "have", required: true }, { status: "missing", required: false }])).toBe(67);
    expect(scoreItems([{ status: "unclear", required: true }])).toBe(50);
    expect(scoreItems([{ status: "have", required: false }, { status: "have", required: true }])).toBe(100);
  });

  it("пустой список — 0, а не NaN", () => {
    expect(scoreItems([])).toBe(0);
  });
});

describe("buildReport", () => {
  it("всё есть — 100%, готово к отправке, вопросов пациенту нет даже если модель их прислала", () => {
    const r = buildReport(assessment({}, { patientQuestions: ["Лишний вопрос?"] }), meta);
    expect(r.score).toBe(100);
    expect(r.readyToSend).toBe(true);
    expect(r.missingRequired).toEqual([]);
    expect(r.patientQuestions.messages).toEqual([]);
    expect(readinessLevel(r)).toBe("ready");
  });

  it("нет обязательного пункта — не готово, он назван, вопросы пациенту сохраняются", () => {
    const r = buildReport(
      assessment({ recent_tests: "missing", patient_goal: "missing" }, { patientQuestions: ["Есть ли свежие анализы?"], patientLanguage: "ru" }),
      meta
    );
    expect(r.readyToSend).toBe(false);
    expect(r.missingRequired).toEqual(["Свежие обследования и анализы", "Чего пациент ждёт от лечения"]);
    expect(r.patientQuestions).toEqual({ language: "ru", messages: ["Есть ли свежие анализы?"] });
    expect(readinessLevel(r)).toBe("incomplete");
  });

  it("нет только необязательного пункта — готово", () => {
    const r = buildReport(assessment({ logistics: "missing" }), meta);
    expect(r.readyToSend).toBe(true);
    expect(r.missingRequired).toEqual([]);
    expect(readinessLevel(r)).toBe("ready");
  });

  it("«неясно» в обязательном пункте — можно отправлять, но уровень «проверьте», и спросить пациента можно", () => {
    const r = buildReport(assessment({ diagnosis: "unclear" }, { patientQuestions: ["Что написано в заключении?"] }), meta);
    expect(r.readyToSend).toBe(true);
    expect(readinessLevel(r)).toBe("check");
    expect(r.patientQuestions.messages).toEqual(["Что написано в заключении?"]);
  });

  it("пункты под диагноз входят в отчёт, получают номера и влияют на готовность", () => {
    const r = buildReport(
      assessment(
        {},
        { specific: [{ label: "B-скан глаза", status: "missing", required: true }, { label: "КТ орбиты", status: "missing", required: false }] }
      ),
      meta
    );
    expect(r.items.filter((i) => i.kind === "specific").map((i) => i.id)).toEqual(["specific-1", "specific-2"]);
    expect(r.missingRequired).toEqual(["B-скан глаза"]);
    expect(r.readyToSend).toBe(false);
  });

  it("подписи и обязательность базовых пунктов берутся из кода, а не из ответа модели", () => {
    const r = buildReport(assessment({}), meta);
    for (const def of BASE_ITEMS) {
      const item = r.items.find((i) => i.id === def.id);
      expect(item).toMatchObject({ label: def.label, required: def.required, kind: "base" });
    }
  });

  it("записывает время, способ запуска, модель и основу проверки", () => {
    const r = buildReport(assessment({}), { ...meta, trigger: "handoff" });
    expect(r).toMatchObject({ generatedAt: NOW.toISOString(), trigger: "handoff", model: "test-model", basis: BASIS });
  });
});

describe("isReportStale", () => {
  const report = { generatedAt: "2026-12-05T10:00:00.000Z" };
  it("устарел, если после проверки было сообщение", () => {
    expect(isReportStale(report, "2026-12-05T10:00:01.000Z")).toBe(true);
  });
  it("не устарел, если сообщение раньше проверки, нет сообщений или дата битая", () => {
    expect(isReportStale(report, "2026-12-05T09:59:59.000Z")).toBe(false);
    expect(isReportStale(report, undefined)).toBe(false);
    expect(isReportStale(report, "не дата")).toBe(false);
  });
});

describe("buildCompletenessMaterial", () => {
  const base = {
    today: "2026-12-05",
    documentsText: "",
    documentsPending: 0,
    photosUnread: 0,
    transcript: "",
  };

  it("без документов и переписки так и говорит, имени и телефона в запросе нет", () => {
    const text = buildCompletenessMaterial(base);
    expect(text).toContain("Today: 2026-12-05");
    expect(text).toContain("No document has been read into the case file yet.");
    expect(text).toContain("The patient has not written anything yet.");
    expect(text).not.toMatch(/Patient name|Phone/i);
  });

  it("добавляет известные факты, документы и переписку", () => {
    const text = buildCompletenessMaterial({
      ...base,
      age: 45,
      dob: "1981-03-02",
      gender: "Male",
      diagnosisOnFile: "диагноз в карточке",
      homeLocation: "Худжанд",
      proceduresDone: ["операция А", "операция Б"],
      documentsText: "# PATIENT DOCUMENTS ALREADY READ AND TRANSLATED\nDocument 1: Discharge summary",
      transcript: "# WHATSAPP CONVERSATION WITH THE PATIENT SO FAR\nPatient: здравствуйте",
    });
    expect(text).toContain("Age on file: 45");
    expect(text).toContain("Date of birth on file: 1981-03-02");
    expect(text).toContain("Sex on file: Male");
    expect(text).toContain("Procedures already done: операция А, операция Б");
    expect(text).toContain("Document 1: Discharge summary");
    expect(text).toContain("Patient: здравствуйте");
    expect(text).not.toContain("No document has been read");
  });

  it("предупреждает про документы в обработке и непрочитанные фото", () => {
    const text = buildCompletenessMaterial({ ...base, documentsPending: 2, photosUnread: 3 });
    expect(text).toContain('2 document(s) are still being read');
    expect(text).toContain("3 photo(s) from the chat have not been read into documents yet");
    // картинки не прикладываются, поэтому модель не должна думать, что их можно прочитать самой
    expect(text).not.toMatch(/attached as images|read them yourself/);
  });

  it("без особых обстоятельств раздела NOTES нет", () => {
    expect(buildCompletenessMaterial(base)).not.toContain("# NOTES");
  });
});
