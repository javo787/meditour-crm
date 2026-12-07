// Состояние левого меню (развёрнуто / узкая колонка с иконками) и его запоминание в браузере.
// Выбор хранится в localStorage; пока выбора нет, меню узкое на планшетах и развёрнутое на широких экранах.
// Инлайн-скрипт SIDEBAR_INIT_SCRIPT ставит атрибут на <html> ещё до отрисовки, чтобы меню не «прыгало»
// при загрузке; Tailwind-вариант `sidebar-collapsed:` (tailwind.config.ts) смотрит на этот атрибут.

export type SidebarState = "expanded" | "collapsed";

export const SIDEBAR_STORAGE_KEY = "crm.sidebar";
export const SIDEBAR_ATTRIBUTE = "data-sidebar";
/** С этой ширины экрана (px) меню по умолчанию развёрнуто; уже — узкое. */
export const SIDEBAR_EXPAND_FROM_PX = 1280;

export function parseSidebarState(raw: string | null | undefined): SidebarState | null {
  return raw === "expanded" || raw === "collapsed" ? raw : null;
}

export function defaultSidebarState(viewportWidth: number): SidebarState {
  return viewportWidth < SIDEBAR_EXPAND_FROM_PX ? "collapsed" : "expanded";
}

/** Сохранённый выбор, а если его нет (или хранилище недоступно), значение по ширине экрана. */
export function resolveSidebarState(viewportWidth: number, storage?: Pick<Storage, "getItem"> | null): SidebarState {
  try {
    const saved = parseSidebarState(storage?.getItem(SIDEBAR_STORAGE_KEY));
    if (saved) return saved;
  } catch {
    /* приватный режим или заблокированное хранилище: работаем по умолчанию */
  }
  return defaultSidebarState(viewportWidth);
}

export function saveSidebarState(state: SidebarState, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    storage?.setItem(SIDEBAR_STORAGE_KEY, state);
  } catch {
    /* выбор просто не запомнится */
  }
}

export function applySidebarState(state: SidebarState, root: HTMLElement = document.documentElement): void {
  root.setAttribute(SIDEBAR_ATTRIBUTE, state);
}

/** Что сейчас выставлено на <html>; если ничего, вычисляем так же, как инлайн-скрипт. */
export function currentSidebarState(): SidebarState {
  const fromDom = parseSidebarState(document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE));
  if (fromDom) return fromDom;
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  return resolveSidebarState(window.innerWidth, storage);
}

/** Та же логика, что в resolveSidebarState, одной строкой для <head> (выполняется до первой отрисовки). */
export const SIDEBAR_INIT_SCRIPT =
  `(function(){try{var s=localStorage.getItem(${JSON.stringify(SIDEBAR_STORAGE_KEY)});` +
  `var c=s==="collapsed"||(s!=="expanded"&&window.innerWidth<${SIDEBAR_EXPAND_FROM_PX});` +
  `document.documentElement.setAttribute(${JSON.stringify(SIDEBAR_ATTRIBUTE)},c?"collapsed":"expanded")}catch(e){}})();`;
