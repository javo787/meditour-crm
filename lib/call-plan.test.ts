import {
  applyCallResult,
  briefKey,
  callPurposeLabel,
  canStartCall,
  CALL_OBJECTIONS,
  CALL_OUTCOMES,
  isCallDue,
  MAX_NO_ANSWER_ATTEMPTS,
  planAfterEstimate,
  suggestNextStep,
  touchInDays,
} from "./call-plan";
import type { CallPlan, Lead } from "./types";

const TZ = "Asia/Dushanbe"; // UTC+5, без перехода на летнее время
// 12:30 по Душанбе, суббота 5 декабря 2026
const NOW = new Date("2026-12-05T07:30:00.000Z");
const endOfDushanbe = (ymd: string) => new Date(`${ymd}T23:59:59.999+05:00`).toISOString();

const plan = (over: Partial<CallPlan> = {}): CallPlan => ({ purpose: "after_estimate", attempt: 1, createdAt: "2026-12-05T07:00:00.000Z", ...over });
const lead = (over: Partial<Pick<Lead, "stage" | "callPlan" | "nextTouch" | "noResponse">> = {}) => ({
  stage: "estimate_sent" as const,
  callPlan: plan(),
  nextTouch: endOfDushanbe("2026-12-06"),
  noResponse: false,
  ...over,
});

describe("touchInDays / planAfterEstimate", () => {
  it("срок — конец календарного дня по Душанбе, как у остальных касаний", () => {
    expect(touchInDays(1, NOW, TZ)).toBe(endOfDushanbe("2026-12-06"));
    expect(touchInDays(0, NOW, TZ)).toBe(endOfDushanbe("2026-12-05"));
    expect(touchInDays(3, NOW, TZ)).toBe(endOfDushanbe("2026-12-08"));
  });

  it("ответ клиники отправлен поздно вечером — звонок всё равно «завтра», а не через 24 часа", () => {
    const lateEvening = new Date("2026-12-05T18:50:00.000Z"); // 23:50 по Душанбе
    expect(touchInDays(1, lateEvening, TZ)).toBe(endOfDushanbe("2026-12-06"));
  });

  it("первый звонок: через день, попытка 1, у плана есть метка времени создания", () => {
    const { plan: p, nextTouch } = planAfterEstimate(NOW, TZ);
    expect(p).toMatchObject({ purpose: "after_estimate", attempt: 1, createdAt: NOW.toISOString() });
    expect(nextTouch).toBe(endOfDushanbe("2026-12-06"));
  });
});

describe("suggestNextStep", () => {
  it("каждый исход, кроме отказа, называет следующий шаг", () => {
    for (const { id } of CALL_OUTCOMES) {
      const step = suggestNextStep(id, 1);
      if (id === "declined") expect(step.days).toBeNull();
      else {
        expect(step.days).toBeGreaterThan(0);
        expect(step.note.length).toBeGreaterThan(0);
        expect(step.purpose).not.toBeNull();
      }
    }
  });

  it("думает — через 3 дня и «Ожидание решения»; нужны ответы — завтра; готов — завтра за паспортом", () => {
    expect(suggestNextStep("thinking")).toMatchObject({ days: 3, stage: "awaiting_decision" });
    expect(suggestNextStep("needs_info")).toMatchObject({ days: 1, stage: "awaiting_decision" });
    expect(suggestNextStep("ready")).toMatchObject({ days: 1 });
    expect(suggestNextStep("ready").stage).toBeUndefined();
    expect(suggestNextStep("ready").note).toMatch(/Паспорт/);
  });

  it("недозвон: 1-я попытка → завтра, 2-я → через 2 дня, 3-я → совет написать в WhatsApp", () => {
    expect(suggestNextStep("no_answer", 1)).toMatchObject({ days: 1, purpose: "retry" });
    expect(suggestNextStep("no_answer", 1).note).toContain("попытка 2 из 3");
    expect(suggestNextStep("no_answer", 2)).toMatchObject({ days: 2 });
    expect(suggestNextStep("no_answer", 2).note).toContain("попытка 3 из 3");
    const third = suggestNextStep("no_answer", MAX_NO_ANSWER_ATTEMPTS);
    expect(third.days).toBe(3);
    expect(third.hint).toContain("WhatsApp");
    expect(third.hint).toContain("3 раза");
  });
});

describe("applyCallResult", () => {
  it("«Думает»: касание через 3 дня, этап «Ожидание решения», лид возвращается в работу, итог в журнал", () => {
    const fx = applyCallResult(lead(), { outcome: "thinking", summary: "  Обсудит с мужем  ", objections: ["family", "price", "price", "bogus"] }, NOW, TZ);
    expect(fx.leadPatch).toEqual({ nextTouch: endOfDushanbe("2026-12-08"), noResponse: false, stage: "awaiting_decision" });
    expect(fx.log).toMatchObject({ outcome: "thinking", attempt: 1, summary: "Обсудит с мужем", objections: ["family", "price"], nextTouch: endOfDushanbe("2026-12-08") });
    expect(fx.plan).toMatchObject({ purpose: "followup", attempt: 1, createdAt: NOW.toISOString() });
  });

  it("явная дата координатора главнее рекомендации", () => {
    const chosen = endOfDushanbe("2026-12-20");
    const fx = applyCallResult(lead(), { outcome: "thinking", nextTouch: chosen }, NOW, TZ);
    expect(fx.leadPatch.nextTouch).toBe(chosen);
    expect(fx.log.nextTouch).toBe(chosen);
  });

  it("этап двигается только из «Смета отправлена»: из «Ожидание решения» не трогаем", () => {
    expect(applyCallResult(lead({ stage: "awaiting_decision" }), { outcome: "thinking" }, NOW, TZ).leadPatch.stage).toBeUndefined();
    expect(applyCallResult(lead({ stage: "estimate_sent" }), { outcome: "callback" }, NOW, TZ).leadPatch.stage).toBeUndefined();
  });

  it("«Готов ехать»: этап не меняется, следующий звонок — за паспортом", () => {
    const fx = applyCallResult(lead(), { outcome: "ready" }, NOW, TZ);
    expect(fx.leadPatch.stage).toBeUndefined();
    expect(fx.plan?.note).toMatch(/Паспорт/);
    expect(fx.next.hint).toContain("Выиграно");
  });

  it("недозвон: попытка растёт, следующий звонок завтра; на третьей — совет написать", () => {
    const first = applyCallResult(lead(), { outcome: "no_answer" }, NOW, TZ);
    expect(first.plan).toMatchObject({ purpose: "retry", attempt: 2 });
    expect(first.leadPatch.nextTouch).toBe(endOfDushanbe("2026-12-06"));
    expect(first.leadPatch.stage).toBeUndefined();

    const third = applyCallResult(lead({ callPlan: plan({ purpose: "retry", attempt: 3 }) }), { outcome: "no_answer" }, NOW, TZ);
    expect(third.plan?.attempt).toBe(4);
    expect(third.next.hint).toContain("WhatsApp");
  });

  it("после дозвона серия попыток начинается заново", () => {
    const fx = applyCallResult(lead({ callPlan: plan({ purpose: "retry", attempt: 3 }) }), { outcome: "needs_info" }, NOW, TZ);
    expect(fx.plan?.attempt).toBe(1);
    expect(fx.log.attempt).toBe(3);
  });

  it("отказ: этап «Отказ», причина — введённая или из заметки, звонков больше нет, касание не трогаем", () => {
    const withReason = applyCallResult(lead(), { outcome: "declined", declinedReason: " Дорого ", summary: "Выбрал другую клинику" }, NOW, TZ);
    expect(withReason.leadPatch).toEqual({ stage: "declined", declinedReason: "Дорого" });
    expect(withReason.plan).toBeNull();

    const fromSummary = applyCallResult(lead(), { outcome: "declined", summary: "Выбрал другую клинику" }, NOW, TZ);
    expect(fromSummary.leadPatch.declinedReason).toBe("Выбрал другую клинику");

    expect(applyCallResult(lead(), { outcome: "declined" }, NOW, TZ).leadPatch).toEqual({ stage: "declined" });
  });

  it("закрытый лид этап не меняет", () => {
    expect(applyCallResult(lead({ stage: "won" }), { outcome: "thinking" }, NOW, TZ).leadPatch.stage).toBeUndefined();
  });

  it("без плана (звонок вне задачи) всё равно считается первой попыткой", () => {
    const fx = applyCallResult({ stage: "estimate_sent" }, { outcome: "no_answer" }, NOW, TZ);
    expect(fx.log.attempt).toBe(1);
    expect(fx.plan?.attempt).toBe(2);
  });
});

describe("isCallDue / canStartCall / подписи", () => {
  it("пора звонить: срок сегодня или раньше, лид активен, план есть", () => {
    expect(isCallDue(lead({ nextTouch: endOfDushanbe("2026-12-05") }), NOW, TZ)).toBe(true);
    expect(isCallDue(lead({ nextTouch: endOfDushanbe("2026-12-01") }), NOW, TZ)).toBe(true);
    expect(isCallDue(lead({ nextTouch: endOfDushanbe("2026-12-06") }), NOW, TZ)).toBe(false);
  });

  it("не пора: нет плана, «без ответа», закрытый лид", () => {
    const due = endOfDushanbe("2026-12-05");
    expect(isCallDue(lead({ nextTouch: due, callPlan: undefined }), NOW, TZ)).toBe(false);
    expect(isCallDue(lead({ nextTouch: due, noResponse: true }), NOW, TZ)).toBe(false);
    expect(isCallDue(lead({ nextTouch: due, stage: "declined" }), NOW, TZ)).toBe(false);
  });

  it("запланировать вручную можно для «Смета отправлена» и «Ожидание решения» без плана", () => {
    expect(canStartCall({ stage: "estimate_sent" })).toBe(true);
    expect(canStartCall({ stage: "awaiting_decision" })).toBe(true);
    expect(canStartCall({ stage: "new" })).toBe(false);
    expect(canStartCall({ stage: "estimate_sent", callPlan: plan() })).toBe(false);
  });

  it("подписи и ключ темы", () => {
    expect(callPurposeLabel({ purpose: "after_estimate", attempt: 1 })).toBe("Позвонить после ответа клиники");
    expect(callPurposeLabel({ purpose: "retry", attempt: 2 })).toBe("Повторный звонок, попытка 2");
    expect(briefKey(plan())).toBe("2026-12-05T07:00:00.000Z");
    expect(new Set(CALL_OBJECTIONS.map((o) => o.id)).size).toBe(CALL_OBJECTIONS.length);
  });
});
