/** @jest-environment jsdom */
import {
  LEAD_TAB_IDS,
  RAIL_ATTRIBUTE,
  RAIL_INIT_SCRIPT,
  RAIL_STORAGE_KEY,
  hashForTab,
  leadInitials,
  nextTabByKey,
  parseRailState,
  resolveLeadHash,
} from "@/lib/lead-workspace";

describe("resolveLeadHash", () => {
  it("ссылка #call открывает «Обзор» и указывает блок звонка", () => {
    expect(resolveLeadHash("#call")).toEqual({ tab: "overview", anchor: "call" });
  });
  it("#completeness открывает «Документы» и указывает блок проверки", () => {
    expect(resolveLeadHash("#completeness")).toEqual({ tab: "documents", anchor: "completeness" });
  });
  it("названия вкладок открывают сами вкладки, регистр и # не важны", () => {
    expect(resolveLeadHash("#chat")).toEqual({ tab: "chat" });
    expect(resolveLeadHash("Request")).toEqual({ tab: "request" });
    expect(resolveLeadHash("#documents")).toEqual({ tab: "documents" });
    expect(resolveLeadHash("#overview")).toEqual({ tab: "overview" });
  });
  it("чужие и служебные хэши игнорируются", () => {
    expect(resolveLeadHash("")).toBeNull();
    expect(resolveLeadHash("#что-то")).toBeNull();
    expect(resolveLeadHash("#constructor")).toBeNull();
    expect(resolveLeadHash("#__proto__")).toBeNull();
  });
});

describe("hashForTab", () => {
  it("у «Обзора» хэша нет, у остальных он совпадает с названием вкладки и снова открывает её", () => {
    expect(hashForTab("overview")).toBe("");
    for (const id of LEAD_TAB_IDS.filter((t) => t !== "overview")) {
      expect(resolveLeadHash(hashForTab(id))?.tab).toBe(id);
    }
  });
});

describe("nextTabByKey", () => {
  it("стрелки ходят по кругу, Home и End прыгают к краям", () => {
    expect(nextTabByKey("overview", "ArrowRight")).toBe("chat");
    expect(nextTabByKey("request", "ArrowRight")).toBe("overview");
    expect(nextTabByKey("overview", "ArrowLeft")).toBe("request");
    expect(nextTabByKey("documents", "Home")).toBe("overview");
    expect(nextTabByKey("chat", "End")).toBe("request");
  });
  it("остальные клавиши не трогаем", () => {
    expect(nextTabByKey("chat", "Enter")).toBeNull();
    expect(nextTabByKey("chat", "a")).toBeNull();
  });
});

describe("leadInitials", () => {
  it("две первые буквы имени", () => {
    expect(leadInitials("Тест Пациентов")).toBe("ТП");
    expect(leadInitials("test patient third")).toBe("TP");
    expect(leadInitials("Один")).toBe("О");
  });
  it("пропускает знаки в начале слов", () => {
    expect(leadInitials("«Тест» (Пациент)")).toBe("ТП");
  });
  it("если имя пустое или это номер, показывает #", () => {
    expect(leadInitials("")).toBe("#");
    expect(leadInitials("   ")).toBe("#");
    expect(leadInitials("+992 000 000 000")).toBe("#");
  });
});

describe("правая панель: запоминание", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute(RAIL_ATTRIBUTE);
    window.localStorage.clear();
  });
  const run = () => {
    // eslint-disable-next-line no-new-func
    new Function(RAIL_INIT_SCRIPT)();
    return document.documentElement.getAttribute(RAIL_ATTRIBUTE);
  };

  it("parseRailState: скрыто только при явном closed", () => {
    expect(parseRailState("closed")).toBe("closed");
    expect(parseRailState("open")).toBe("open");
    expect(parseRailState(null)).toBe("open");
    expect(parseRailState("мусор")).toBe("open");
  });
  it("скрипт для <head> ставит атрибут только если панель скрыта", () => {
    expect(run()).toBeNull();
    window.localStorage.setItem(RAIL_STORAGE_KEY, "closed");
    expect(run()).toBe("closed");
  });
  it("скрипт не падает без доступа к хранилищу", () => {
    const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => run()).not.toThrow();
    spy.mockRestore();
  });
});
