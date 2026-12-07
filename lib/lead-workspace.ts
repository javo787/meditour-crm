// Карточка лида: вкладки, якоря-ссылки на них и запоминание «правая панель скрыта».
// Чистая логика без React: покрыта lib/lead-workspace.test.ts.

export type LeadTab = "overview" | "chat" | "documents" | "request";

export const LEAD_TAB_IDS: LeadTab[] = ["overview", "chat", "documents", "request"];

/** Ссылка вида /dashboard/leads/<id>#call открывает нужную вкладку и прокручивает к блоку. */
const HASH_TARGETS: Record<string, { tab: LeadTab; anchor?: string }> = {
  overview: { tab: "overview" },
  call: { tab: "overview", anchor: "call" },
  chat: { tab: "chat" },
  documents: { tab: "documents" },
  completeness: { tab: "documents", anchor: "completeness" },
  request: { tab: "request" },
};

export function resolveLeadHash(hash: string): { tab: LeadTab; anchor?: string } | null {
  const key = hash.replace(/^#/, "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HASH_TARGETS, key) ? HASH_TARGETS[key] : null;
}

/** Хэш для адресной строки: у вкладки «Обзор» его нет, чтобы адрес оставался чистым. */
export function hashForTab(tab: LeadTab): string {
  return tab === "overview" ? "" : `#${tab}`;
}

/** Соседняя вкладка по стрелкам, Home и End (как в стандартном шаблоне ARIA для вкладок). */
export function nextTabByKey(current: LeadTab, key: string): LeadTab | null {
  const i = LEAD_TAB_IDS.indexOf(current);
  switch (key) {
    case "ArrowRight":
      return LEAD_TAB_IDS[(i + 1) % LEAD_TAB_IDS.length];
    case "ArrowLeft":
      return LEAD_TAB_IDS[(i - 1 + LEAD_TAB_IDS.length) % LEAD_TAB_IDS.length];
    case "Home":
      return LEAD_TAB_IDS[0];
    case "End":
      return LEAD_TAB_IDS[LEAD_TAB_IDS.length - 1];
    default:
      return null;
  }
}

/** Инициалы для кружка в шапке: первые буквы двух первых слов; если имя — номер или пусто, то «#». */
export function leadInitials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => Array.from(word).find((ch) => /[\p{L}\p{N}]/u.test(ch)) ?? "")
    .filter(Boolean)
    .join("")
    .toUpperCase();
  return /\p{L}/u.test(letters) ? letters : "#";
}

// Правая панель (этап, метки, заметки): скрывается кнопкой, выбор помнится. Атрибут на <html> ставится
// скриптом в <head> до отрисовки, чтобы панель не «мигала» при загрузке; Tailwind-вариант `rail-closed:`.
export const RAIL_STORAGE_KEY = "crm.lead.rail";
export const RAIL_ATTRIBUTE = "data-lead-rail";
export type RailState = "open" | "closed";

export function parseRailState(raw: string | null | undefined): RailState {
  return raw === "closed" ? "closed" : "open";
}

export const RAIL_INIT_SCRIPT =
  `(function(){try{if(localStorage.getItem(${JSON.stringify(RAIL_STORAGE_KEY)})==="closed")` +
  `document.documentElement.setAttribute(${JSON.stringify(RAIL_ATTRIBUTE)},"closed")}catch(e){}})();`;
