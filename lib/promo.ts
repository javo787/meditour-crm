// Акция: кому писать и что — в «Возврате» и в ответах бота. Чистая логика без БД и сети (экран берёт отсюда тексты).
// Дизайн: docs/superpowers/specs/2026-12-29-promo-mode-design.md.

import { EXCLUDED_TAG_RE, PRICE_RE, realMessages } from "@/lib/reactivation";
import { stripTrailingPeriod, type DialogLanguage } from "@/lib/humanize";
import type { ChatMessage, Lead } from "@/lib/types";

/** С 29 декабря до конца 31 января по Душанбе. */
const PROMO_START = Date.parse("2026-12-29T00:00:00+05:00");
const PROMO_END = Date.parse("2027-02-01T00:00:00+05:00");

export const promoActive = (now: Date) => now.getTime() >= PROMO_START && now.getTime() < PROMO_END;

/** Текст одобрен заранее: условия акции ИИ не пересказывает. uzc — узбекский кириллицей. */
export const PROMO_TEXTS = {
  tg: "Ассалому алайкум! Ин Meditur HBG. То 31 январ аксия дорем: агар барои табобат ба Ҳиндустон равед, барои ҳама гуна табобат 500$ тахфиф медиҳем. Мехоҳед, ки нархи табобати шуморо бо тахфиф ҳисоб кунем?",
  ru: "Здравствуйте! Это Meditur HBG. У нас акция: если поехать на лечение в Индию до 31 января, даём скидку 500$ на любое лечение. Хотите, посчитаем стоимость вашего лечения со скидкой?",
  uz: "Assalomu alaykum! Bu Meditur HBG. Aksiyamiz bor: 31-yanvargacha davolanish uchun Hindistonga borsangiz, istalgan davolanishga 500$ chegirma beramiz. Davolanishingiz narxini chegirma bilan hisoblab beraylikmi?",
  uzc: "Ассалому алайкум! Бу Meditur HBG. Акциямиз бор: 31 январгача даволаниш учун Ҳиндистонга борсангиз, исталган даволанишга 500$ чегирма берамиз. Даволанишингиз нархини чегирма билан ҳисоблаб берайликми?",
};

export type PromoLanguage = keyof typeof PROMO_TEXTS;

/** Отдельный пузырь бота после ответа: без приветствия и вопроса, они уже есть в самом ответе. */
export const BOT_PROMO_TEXTS: Record<PromoLanguage, string> = {
  tg: "Дар омади гап, то 31 январ аксия дорем: агар барои табобат ба Ҳиндустон равед, барои ҳама гуна табобат 500$ тахфиф медиҳем",
  ru: "Кстати, у нас акция: если поехать на лечение в Индию до 31 января, даём скидку 500$ на любое лечение",
  uz: "Aytgancha, aksiyamiz bor: 31-yanvargacha davolanish uchun Hindistonga borsangiz, istalgan davolanishga 500$ chegirma beramiz",
  uzc: "Айтганча, акциямиз бор: 31 январгача даволаниш учун Ҳиндистонга борсангиз, исталган даволанишга 500$ чегирма берамиз",
};

/** Прямой ответ на вопрос об акции: те же условия без «кстати». */
export const PROMO_ANSWER_TEXTS: Record<PromoLanguage, string> = {
  tg: "То 31 январ аксия дорем: агар барои табобат ба Ҳиндустон равед, барои ҳама гуна табобат 500$ тахфиф медиҳем",
  ru: "У нас акция: если поехать на лечение в Индию до 31 января, даём скидку 500$ на любое лечение",
  uz: "Aksiyamiz bor: 31-yanvargacha davolanish uchun Hindistonga borsangiz, istalgan davolanishga 500$ chegirma beramiz",
  uzc: "Акциямиз бор: 31 январгача даволаниш учун Ҳиндистонга борсангиз, исталган даволанишга 500$ чегирма берамиз",
};

/** Следующий шаг, если кроме условий сказать нечего (вопрос из одобренного текста рассылки). */
export const PROMO_QUESTIONS: Record<PromoLanguage, string> = {
  tg: "Мехоҳед, ки нархи табобати шуморо бо тахфиф ҳисоб кунем?",
  ru: "Хотите, посчитаем стоимость вашего лечения со скидкой?",
  uz: "Davolanishingiz narxini chegirma bilan hisoblab beraylikmi?",
  uzc: "Даволанишингиз нархини чегирма билан ҳисоблаб берайликми?",
};

// «500$» целиком: не часть «1 500$» и не начало «$5000».
const AMOUNT_500 = /(?<!\d[\s.,]?)500\s*(\$|долл|usd)|\$\s*500(?![\s.,]?\d)/i;
const OFFER_WORDS = /тахфиф|скидк|чегирма|chegirma|акци|аксия|aksiya/i;

export const mentionsPromo = (text: string) => AMOUNT_500.test(text) && OFFER_WORDS.test(text);

// Речь о скидке. Слово с начала: «реакция» и «фракция выброса» — не про акцию.
const PROMO_TALK = /(?<!\p{L})(акци(я|и|ю|ей|ям|ями|ях|й)(?!\p{L})|акция|аксия|aksiya|a[kc]tsiya|akciya|скид(?:к|о[кч])|skidk|тахфиф|чегирма|chegirma)/iu;

/** Спрашивает ли о скидке то, что пациент написал после нашего последнего сообщения. */
function asksAboutPromo(history: ChatMessage[]): boolean {
  const messages = realMessages(history);
  for (let i = messages.length - 1; i >= 0 && messages[i].from === "patient"; i--) {
    // «[документ: …]» — наша пометка, а не слова пациента.
    if (PROMO_TALK.test((messages[i].transcript?.text ?? messages[i].text).replace(/\[[^\]]*\]/g, " "))) return true;
  }
  return false;
}

/** Убирает из пузыря только предложения о скидке: цена и следующий шаг остаются. */
function withoutPromoTalk(bubble: string): string {
  if (!PROMO_TALK.test(bubble)) return bubble;
  const rest = bubble.split(/(?<=[.!?…])\s+/).filter((sentence) => !PROMO_TALK.test(sentence));
  return stripTrailingPeriod(rest.join(" "));
}

/** Говорили ли этому человеку о скидке мы сами: бот, координатор или рассылка из «Возврата». */
export const toldPromo = (messages: ChatMessage[]) =>
  realMessages(messages).some((m) => m.from !== "patient" && mentionsPromo(m.text));

/** Открыт и не исключён из рассылок. */
const canOffer = (lead: Lead) =>
  lead.stage !== "won" &&
  lead.stage !== "declined" &&
  !lead.reactivationOptOut &&
  !lead.tags?.some((t) => EXCLUDED_TAG_RE.test(t));

/** Почему лиду вообще можно писать об акции: открыт, не исключён и сам нам писал. */
export function promoAllowed(lead: Lead, messages: ChatMessage[]): boolean {
  if (!canOffer(lead)) return false;
  return realMessages(messages).some((m) => m.from === "patient");
}

/** Почему лид в списке получателей сметы; null — не в списке. */
export function promoReason(lead: Lead, messages: ChatMessage[]): string | null {
  if (!promoAllowed(lead, messages)) return null;
  if (lead.stage === "estimate_sent") return "смета отправлена";
  if (lead.stage === "awaiting_decision") return "ждём решения";
  if (lead.estimateSentAt) return "смета отправлена";
  if (lead.tags?.some((t) => /акци/i.test(t))) return "метка «акция»";
  // Только координатор: бот цену не считает, а его «нарх баъди хулоса» — не смета.
  const told = realMessages(messages).some((m) => m.from === "coordinator" && PRICE_RE.test(m.text));
  return told ? "называли сумму" : null;
}

const words = (list: string) => new Set(list.split(" "));
const RU = words(
  "здравствуйте привет добрый день не на что можно сколько стоит лечение хочу узнать цену у меня болит как это есть да нет спасибо пожалуйста если я мы вы для операция будет нужно врач"
);
const TG = words(
  "салом ассалому ман ба аз ки чи чӣ кор шумо лозим мешавад аст барои дорам мехохам кунам касал хастам рахмат не нест чанд пул табобат духтур бемор"
);
const UZ_CYRILLIC = words("менга керак қанча бўлади нима учун яхши раҳмат рахмат бор йўқ қилиш борами касаллик даволаш");
const UZ_LATIN = words("assalomu alaykum qancha kerak menga men bor yoq yaxshi rahmat nima uchun bormi davolash kasal turadi");

export function detectLanguage(messages: ChatMessage[]): PromoLanguage {
  const text = messages
    .filter((m) => m.from === "patient")
    .map((m) => m.transcript?.text ?? m.text)
    .join(" ")
    // «[голосовое сообщение]», «[документ: …]» — наши пометки, а не язык пациента.
    .replace(/\[[^\]]*\]/g, " ")
    .toLowerCase();
  const tokens = text.match(/\p{L}+/gu) ?? [];
  const count = (list: Set<string>) => tokens.filter((t) => list.has(t)).length;

  if (/ў/.test(text)) return "uzc";
  if (/[ӣӯҷ]/.test(text)) return "tg";
  if (/[а-яё]/.test(text)) {
    const tg = count(TG);
    const ru = count(RU) + (text.match(/[ыщ]/g)?.length ?? 0);
    const uz = count(UZ_CYRILLIC);
    if (uz > tg && uz > ru) return "uzc";
    return ru > tg ? "ru" : "tg";
  }
  return count(UZ_LATIN) > 0 ? "uz" : "tg";
}

/**
 * Ответ бота с акцией. Условия всегда добавляет код, а не модель — они не исказятся:
 * спросили о скидке (или модель сама заговорила о ней) без точных условий — ставим одобренный
 * ответ; не спрашивали и ещё не говорили — один раз дописываем после ответа.
 */
export function withPromo(
  bubbles: string[],
  params: { lead?: Lead; history: ChatMessage[]; language?: DialogLanguage; handoff: boolean; now: Date }
): string[] {
  const { lead, history, handoff, now } = params;
  if (!promoActive(now) || bubbles.some(mentionsPromo)) return bubbles;
  const answerNeeded = asksAboutPromo(history) || bubbles.some((b) => PROMO_TALK.test(b));
  if (!answerNeeded && (!bubbles.length || handoff || (lead && !canOffer(lead)) || toldPromo(history))) return bubbles;

  let language: PromoLanguage = params.language ?? detectLanguage(history);
  // Узбекский — тем же письмом, что и сам ответ.
  if (language === "uz" && bubbles.some((b) => /[а-яё]/i.test(b))) language = "uzc";
  if (!answerNeeded) return [...bubbles, BOT_PROMO_TEXTS[language]];

  const rest = bubbles.map(withoutPromoTalk).filter(Boolean);
  if (rest.length || handoff) return [PROMO_ANSWER_TEXTS[language], ...rest];
  return [PROMO_ANSWER_TEXTS[language], PROMO_QUESTIONS[language]];
}

/** Что модель должна знать об акции, чтобы ответить на вопрос о скидке. */
export function promoHint(now: Date): string | undefined {
  if (!promoActive(now)) return undefined;
  return (
    "(Служебная подсказка, пациент её не видит.) До 31 января действует официальная акция центра: скидка 500$ " +
    "на любое лечение, если пациент поедет лечиться в Индию до 31 января. Сам о ней первым не пиши: сообщение " +
    "об акции система добавит один раз. Если пациент спрашивает о скидке или акции — подтверди только эти " +
    "условия и ничего не добавляй; это акция центра, а не твоя скидка. Остальные подробности уточнит координатор."
  );
}
