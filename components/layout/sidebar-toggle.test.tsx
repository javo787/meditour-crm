/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { SidebarToggle } from "@/components/layout/sidebar-toggle";
import { SIDEBAR_ATTRIBUTE, SIDEBAR_STORAGE_KEY } from "@/lib/sidebar-pref";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.documentElement.removeAttribute(SIDEBAR_ATTRIBUTE);
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const toggle = () => container.querySelector("button") as HTMLButtonElement;
async function mount() {
  await act(async () => {
    root.render(<SidebarToggle />);
  });
}
const click = () =>
  act(async () => {
    toggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

describe("SidebarToggle", () => {
  it("подхватывает состояние, которое скрипт уже поставил на <html>", async () => {
    document.documentElement.setAttribute(SIDEBAR_ATTRIBUTE, "collapsed");
    await mount();
    expect(toggle().getAttribute("aria-label")).toBe("Развернуть меню");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("сворачивает, запоминает выбор и обратно разворачивает", async () => {
    document.documentElement.setAttribute(SIDEBAR_ATTRIBUTE, "expanded");
    await mount();
    expect(toggle().getAttribute("aria-label")).toBe("Свернуть меню");

    await click();
    expect(document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE)).toBe("collapsed");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");
    expect(toggle().getAttribute("aria-label")).toBe("Развернуть меню");

    await click();
    expect(document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE)).toBe("expanded");
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("expanded");
  });

  it("связана с меню для скринридеров и скрыта на телефоне (там своё меню)", async () => {
    await mount();
    expect(toggle().getAttribute("aria-controls")).toBe("app-sidebar");
    expect(toggle().className).toContain("md:flex");
    expect(toggle().className).toContain("hidden");
  });

  it("работает и при недоступном хранилище", async () => {
    document.documentElement.setAttribute(SIDEBAR_ATTRIBUTE, "expanded");
    await mount();
    const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    await click();
    expect(document.documentElement.getAttribute(SIDEBAR_ATTRIBUTE)).toBe("collapsed");
    spy.mockRestore();
  });
});
