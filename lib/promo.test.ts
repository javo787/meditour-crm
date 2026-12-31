import { containsArabicScript, stripTrailingPeriod } from "@/lib/humanize";
import {
  BOT_PROMO_TEXTS,
  detectLanguage,
  PROMO_ANSWER_TEXTS,
  PROMO_QUESTIONS,
  promoActive,
  promoHint,
  promoReason,
  PROMO_TEXTS,
  toldPromo,
  withPromo,
} from "@/lib/promo";
import type { ChatMessage, Lead } from "@/lib/types";

const lead = (patch: Partial<Lead> = {}): Lead => ({
  id: "1",
  name: "Лид",
  phone: "992900000000",
  diagnosis: "Уточняется",
  stage: "first_contact",
  assignee: "—",
  nextTouch: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  aiPaused: false,
  ...patch,
});

const msg = (from: ChatMessage["from"], text: string): ChatMessage => ({
  id: text,
  leadId: "1",
  from,
  text,
  at: "2026-12-01T00:00:00.000Z",
});

const hello = msg("patient", "салом");

describe("promoActive", () => {
  it("starts on 29 December and lasts until the end of 31 January in Dushanbe", () => {
    expect(promoActive(new Date("2026-12-28T18:59:00.000Z"))).toBe(false);
    expect(promoActive(new Date("2026-12-28T19:00:00.000Z"))).toBe(true);
    expect(promoActive(new Date("2027-01-31T18:59:00.000Z"))).toBe(true);
    expect(promoActive(new Date("2027-01-31T19:00:00.000Z"))).toBe(false);
  });
});

describe("promoReason", () => {
  it.each([
    [{ stage: "estimate_sent" as const }, "смета отправлена"],
    [{ stage: "awaiting_decision" as const }, "ждём решения"],
    [{ estimateSentAt: "2026-11-01T00:00:00.000Z" }, "смета отправлена"],
    [{ tags: ["Акция"] }, "метка «акция»"],
  ])("takes a lead with %j", (patch, reason) => {
    expect(promoReason(lead(patch), [hello])).toBe(reason);
  });

  it("takes a lead whom the coordinator told an amount", () => {
    expect(promoReason(lead(), [hello, msg("coordinator", "Операция 30000$")])).toBe("называли сумму");
    expect(promoReason(lead(), [hello, msg("coordinator", "Такрибан 40000 сомон")])).toBe("называли сумму");
  });

  it("does not count talk about a price without an amount, or an amount the patient wrote", () => {
    expect(promoReason(lead(), [hello, msg("ai", "Нархи табобат баъди хулоса маълум мешавад")])).toBeNull();
    expect(promoReason(lead(), [msg("patient", "ман 5000$ дорам")])).toBeNull();
  });

  it("leaves out closed, excluded and silent leads", () => {
    const warm = { stage: "estimate_sent" as const };
    expect(promoReason(lead({ stage: "declined", estimateSentAt: "2026-11-01" }), [hello])).toBeNull();
    expect(promoReason(lead({ ...warm, reactivationOptOut: true }), [hello])).toBeNull();
    expect(promoReason(lead({ ...warm, tags: ["Партнёр"] }), [hello])).toBeNull();
    expect(promoReason(lead(warm), [msg("coordinator", "Салом")])).toBeNull();
  });
});

describe("detectLanguage", () => {
  it.each([
    ["Ассалому алейкум, ба ман ҷарроҳӣ лозим", "tg"],
    ["салом ман касал хастам ба ман чи кор кунам", "tg"],
    ["Здравствуйте, сколько стоит лечение?", "ru"],
    ["хочу узнать цену операции", "ru"],
    ["Assalomu alaykum, operatsiya qancha turadi?", "uz"],
    ["Салом, менга даволаниш керак, қанча бўлади?", "uzc"],
    ["👍", "tg"],
  ])("«%s» is %s", (text, language) => {
    expect(detectLanguage([msg("patient", text)])).toBe(language);
  });

  it("reads voice transcripts and ignores what we wrote", () => {
    const voice = { ...msg("patient", "🎤"), transcript: { text: "Здравствуйте, у меня болит спина" } as never };
    expect(detectLanguage([msg("ai", "Ассалому алайкум, ҳуҷҷат равон кунед"), voice])).toBe("ru");
  });
});

describe("PROMO_TEXTS", () => {
  it.each(Object.entries(PROMO_TEXTS))("%s states the offer and asks one question", (_, text) => {
    expect(text).toContain("500$");
    expect(text).toContain("31");
    expect(text.match(/\?/g)).toHaveLength(1);
    expect(stripTrailingPeriod(text)).toBe(text);
    expect(containsArabicScript(text)).toBe(false);
  });
});

const NOW = new Date("2026-12-31T06:00:00.000Z");
const AFTER = new Date("2027-02-01T06:00:00.000Z");

describe("toldPromo", () => {
  it.each([PROMO_TEXTS, BOT_PROMO_TEXTS, PROMO_ANSWER_TEXTS].flatMap((t) => Object.values(t)))("recognises our own text «%s»", (text) => {
    expect(toldPromo([msg("ai", text)])).toBe(true);
  });

  it("recognises what the coordinator wrote from the phone", () => {
    expect(toldPromo([msg("coordinator", "Ҳозир скидка $500 ҳаст")])).toBe(true);
  });

  it("is not fooled by other amounts, by the patient, or by an undelivered message", () => {
    expect(toldPromo([msg("coordinator", "Операция 9500$, скидки нет")])).toBe(false);
    expect(toldPromo([msg("coordinator", "УЗИ 500$")])).toBe(false);
    expect(toldPromo([msg("coordinator", "скидка на 1 500$ не действует")])).toBe(false);
    expect(toldPromo([msg("patient", "скидка 500$ есть?")])).toBe(false);
    expect(toldPromo([{ ...msg("ai", BOT_PROMO_TEXTS.ru), deliveryFailed: true }])).toBe(false);
  });
});

describe("withPromo", () => {
  const base = { lead: lead(), history: [hello], language: "tg" as const, handoff: false, now: NOW };

  it("adds the offer after the bot reply, in the language of the reply", () => {
    expect(withPromo(["Салом"], base)).toEqual(["Салом", BOT_PROMO_TEXTS.tg]);
    expect(withPromo(["Здравствуйте"], { ...base, language: "ru" })[1]).toBe(BOT_PROMO_TEXTS.ru);
    expect(withPromo(["Assalomu alaykum"], { ...base, language: "uz" })[1]).toBe(BOT_PROMO_TEXTS.uz);
    expect(withPromo(["Ассалому алайкум"], { ...base, language: "uz" })[1]).toBe(BOT_PROMO_TEXTS.uzc);
  });

  it("guesses the language from the patient when the model did not name it", () => {
    const history = [msg("patient", "Здравствуйте, сколько стоит лечение?")];
    expect(withPromo(["Ответ"], { ...base, history, language: undefined })[1]).toBe(BOT_PROMO_TEXTS.ru);
  });

  it.each([
    ["the person has heard it", { history: [hello, msg("ai", PROMO_TEXTS.tg)] }],
    ["the chat goes to the coordinator", { handoff: true }],
    ["the promo is over", { now: AFTER }],
    ["the lead refused", { lead: lead({ stage: "declined" }) }],
    ["the lead asked not to be written to", { lead: lead({ reactivationOptOut: true }) }],
    ["it is a partner chat", { lead: lead({ tags: ["Партнёр"] }) }],
  ])("adds nothing when %s", (_, patch) => {
    expect(withPromo(["Салом"], { ...base, ...patch })).toEqual(["Салом"]);
  });

  it("adds nothing to an empty reply or to one that already tells about it", () => {
    expect(withPromo([], base)).toEqual([]);
    expect(withPromo([BOT_PROMO_TEXTS.tg], base)).toEqual([BOT_PROMO_TEXTS.tg]);
  });

  it.each(Object.entries(BOT_PROMO_TEXTS))("the %s bubble has no question, greeting or trailing period", (_, text) => {
    expect(text).not.toContain("?");
    expect(text).not.toMatch(/салом|здравствуйте|assalom/i);
    expect(stripTrailingPeriod(text)).toBe(text);
  });
});

describe("withPromo: вопрос об акции", () => {
  const DENIAL_TG = "Мо ягон аксия надорем, чунки нархҳо бевосита аз клиникаҳои Ҳиндустон вобастаанд";
  const answer = PROMO_ANSWER_TEXTS;
  const chat = (question: string) => [hello, msg("ai", "Салом"), msg("patient", question)];
  const base = { lead: lead(), history: chat("Акция"), language: "tg" as const, handoff: false, now: NOW };
  const ru = { ...base, history: chat("А скидка есть?"), language: "ru" as const };

  it("replaces a denial with the approved terms and a next step", () => {
    expect(withPromo([DENIAL_TG], base)).toEqual([answer.tg, PROMO_QUESTIONS.tg]);
  });

  it("drops only the sentence about the discount and keeps the rest of the reply", () => {
    expect(withPromo(["Скидок у нас нет. Пришлите, пожалуйста, заключения."], ru)).toEqual([
      answer.ru,
      "Пришлите, пожалуйста, заключения",
    ]);
  });

  it("answers first when the model talked about something else", () => {
    expect(withPromo(["Пришлите, пожалуйста, заключения"], ru)).toEqual([answer.ru, "Пришлите, пожалуйста, заключения"]);
  });

  it("leaves a reply that already states the terms", () => {
    const reply = ["Да, скидка 500$ до 31 января", "Посчитать стоимость со скидкой?"];
    expect(withPromo(reply, ru)).toEqual(reply);
  });

  it("corrects talk about a discount that the patient did not name", () => {
    const history = chat("Можно дешевле?");
    expect(withPromo(["Насчёт скидки уточню у координатора"], { ...ru, history })).toEqual([
      answer.ru,
      PROMO_QUESTIONS.ru,
    ]);
  });

  it("answers in a chat that goes to the coordinator, without a question", () => {
    expect(withPromo(["Скидок нет"], { ...ru, handoff: true })).toEqual([answer.ru]);
    expect(withPromo(["Подключаю координатора"], { ...ru, handoff: true })).toEqual([answer.ru, "Подключаю координатора"]);
  });

  it("answers even when the model reply was suppressed as a repeat", () => {
    expect(withPromo([], ru)).toEqual([answer.ru, PROMO_QUESTIONS.ru]);
  });

  it("answers only the latest messages, not a question already answered", () => {
    const history = [msg("patient", "скидка есть?"), msg("ai", answer.ru), msg("patient", "спасибо")];
    expect(withPromo(["Пожалуйста"], { ...ru, history })).toEqual(["Пожалуйста"]);
  });

  it("does not take «реакция» or «фракция выброса» for a question about the offer", () => {
    const history = [msg("ai", answer.ru), msg("patient", "У мамы аллергическая реакция, фракция выброса 30")];
    expect(withPromo(["Пришлите заключение кардиолога"], { ...ru, history })).toEqual(["Пришлите заключение кардиолога"]);
  });

  it("changes nothing once the promo is over", () => {
    expect(withPromo(["Скидок нет"], { ...ru, now: AFTER })).toEqual(["Скидок нет"]);
  });

  it.each(Object.entries(PROMO_ANSWER_TEXTS))("the %s answer has no question or trailing period", (_, text) => {
    expect(text).not.toContain("?");
    expect(stripTrailingPeriod(text)).toBe(text);
  });
});

describe("promoHint", () => {
  it("tells the model the terms only while the promo lasts", () => {
    expect(promoHint(NOW)).toContain("500$");
    expect(promoHint(AFTER)).toBeUndefined();
  });
});
