/** @jest-environment jsdom */
import {
  SIDEBAR_ATTRIBUTE,
  SIDEBAR_EXPAND_FROM_PX,
  SIDEBAR_INIT_SCRIPT,
  SIDEBAR_STORAGE_KEY,
  applySidebarState,
  currentSidebarState,
  defaultSidebarState,
  parseSidebarState,
  resolveSidebarState,
  saveSidebarState,
} from "@/lib/sidebar-pref";

const store = (value: string | null) => ({ getItem: () => value });

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

beforeEach(() => {
  document.documentElement.removeAttribute(SIDEBAR_ATTRIBUTE);
  window.localStorage.clear();
  setWidth(1024);
});

describe("состояние левого меню", () => {
  it("принимает только известные значения", () => {
    expect(parseSidebarState("collapsed")).toBe("collapsed");
    expect(parseSidebarState("expanded")).toBe("expanded");
    expect(parseSidebarState("wide")).toBeNull();
    expect(parseSidebarState(null)).toBeNull();
  });

  it("без выбора: узкое на планшете, развёрнутое на широком экране", () => {
    expect(defaultSidebarState(SIDEBAR_EXPAND_FROM_PX - 1)).toBe("collapsed");
    expect(defaultSidebarState(SIDEBAR_EXPAND_FROM_PX)).toBe("expanded");
  });

  it("сохранённый выбор главнее ширины экрана", () => {
    expect(resolveSidebarState(800, store("expanded"))).toBe("expanded");
    expect(resolveSidebarState(1920, store("collapsed"))).toBe("collapsed");
    expect(resolveSidebarState(800, store("мусор"))).toBe("collapsed");
  });

  it("если хранилище недоступно, работает по ширине", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(resolveSidebarState(1920, broken)).toBe("expanded");
    expect(resolveSidebarState(800, null)).toBe("collapsed");
  });

  it("сохранение не падает при недоступном хранилище", () => {
    const broken = {
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => saveSidebarState("collapsed", broken)).not.toThrow();
    saveSidebarState("collapsed", window.localStorage);
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");
  });

  it("applySidebarState и currentSidebarState работают через атрибут <html>", () => {
    applySidebarState("collapsed");
    expect(document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE)).toBe("collapsed");
    expect(currentSidebarState()).toBe("collapsed");
  });

  it("currentSidebarState без атрибута считает так же, как скрипт: по выбору, затем по ширине", () => {
    setWidth(1920);
    expect(currentSidebarState()).toBe("expanded");
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "collapsed");
    expect(currentSidebarState()).toBe("collapsed");
  });
});

describe("инлайн-скрипт для <head>", () => {
  const run = () => {
    document.documentElement.removeAttribute(SIDEBAR_ATTRIBUTE);
    // eslint-disable-next-line no-new-func
    new Function(SIDEBAR_INIT_SCRIPT)();
    return document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE);
  };

  it.each([
    [800, null],
    [1920, null],
    [800, "expanded"],
    [1920, "collapsed"],
    [1920, "что-то"],
  ])("даёт то же, что resolveSidebarState (ширина %i, выбор %s)", (width, saved) => {
    setWidth(width);
    window.localStorage.clear();
    if (saved) window.localStorage.setItem(SIDEBAR_STORAGE_KEY, saved);
    expect(run()).toBe(resolveSidebarState(width, window.localStorage));
  });

  it("не падает, если localStorage бросает исключение", () => {
    const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => run()).not.toThrow();
    spy.mockRestore();
  });
});
