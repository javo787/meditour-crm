/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { LeadWorkspace } from "@/components/leads/lead-workspace";
import { RAIL_ATTRIBUTE, RAIL_STORAGE_KEY } from "@/lib/lead-workspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.documentElement.removeAttribute(RAIL_ATTRIBUTE);
  window.localStorage.clear();
  window.history.replaceState(null, "", "/dashboard/leads/abc");
  container = document.createElement("div");
  container.innerHTML = '<div data-lead-scroll id="scroller"></div>';
  document.body.appendChild(container);
  root = createRoot(container.firstElementChild as HTMLElement);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const PANELS = {
  overview: <div id="call">блок звонка</div>,
  chat: <input aria-label="сообщение" id="chat-input" />,
  documents: <div id="completeness">блок полноты</div>,
  request: <div>запрос врачам</div>,
};

async function mount(props: Partial<React.ComponentProps<typeof LeadWorkspace>> = {}) {
  await act(async () => {
    root.render(<LeadWorkspace panels={PANELS} rail={<div>панель: этап, метки</div>} {...props} />);
  });
}

const tab = (name: string) =>
  Array.from(container.querySelectorAll('[role="tab"]')).find((t) => (t.textContent ?? "").includes(name)) as HTMLElement;
const panel = (id: string) => container.querySelector(`#lead-panel-${id}`) as HTMLElement;
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
const key = (el: Element, k: string) =>
  act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  });
const isHidden = (el: HTMLElement) => el.classList.contains("hidden");

describe("LeadWorkspace: вкладки", () => {
  it("по умолчанию открыт «Обзор», остальные вкладки скрыты, но остаются в странице", async () => {
    await mount();
    expect(tab("Обзор").getAttribute("aria-selected")).toBe("true");
    expect(isHidden(panel("overview"))).toBe(false);
    for (const id of ["chat", "documents", "request"]) expect(isHidden(panel(id))).toBe(true);
    // Скрытая вкладка не размонтирована: набранный текст и загрузки не пропадут.
    expect(container.querySelector("#chat-input")).not.toBeNull();
  });

  it("переключение показывает нужную вкладку и пишет её в адрес", async () => {
    await mount();
    await click(tab("Переписка"));
    expect(isHidden(panel("chat"))).toBe(false);
    expect(isHidden(panel("overview"))).toBe(true);
    expect(tab("Переписка").getAttribute("aria-selected")).toBe("true");
    expect(window.location.hash).toBe("#chat");
    await click(tab("Обзор"));
    expect(window.location.hash).toBe("");
  });

  it("набранный в скрытой вкладке текст сохраняется при переключении", async () => {
    await mount();
    await click(tab("Переписка"));
    const input = container.querySelector("#chat-input") as HTMLInputElement;
    input.value = "черновик";
    await click(tab("Документы"));
    await click(tab("Переписка"));
    expect((container.querySelector("#chat-input") as HTMLInputElement).value).toBe("черновик");
  });

  it("вкладки связаны с панелями для скринридеров и управляются стрелками", async () => {
    await mount();
    const overview = tab("Обзор");
    expect(overview.getAttribute("aria-controls")).toBe("lead-panel-overview");
    expect(panel("overview").getAttribute("aria-labelledby")).toBe("lead-tab-overview");
    expect(overview.tabIndex).toBe(0);
    expect(tab("Переписка").tabIndex).toBe(-1);

    await key(overview, "ArrowRight");
    expect(tab("Переписка").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Переписка"));
    await key(tab("Переписка"), "End");
    expect(tab("Запрос врачам").getAttribute("aria-selected")).toBe("true");
    await key(tab("Запрос врачам"), "ArrowRight");
    expect(tab("Обзор").getAttribute("aria-selected")).toBe("true");
  });

  it("ссылка с #chat открывает «Переписку»", async () => {
    window.history.replaceState(null, "", "/dashboard/leads/abc#chat");
    await mount();
    expect(isHidden(panel("chat"))).toBe(false);
    expect(tab("Переписка").getAttribute("aria-selected")).toBe("true");
  });

  it("ссылка #completeness открывает «Документы» и прокручивает к блоку проверки", async () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    window.history.replaceState(null, "", "/dashboard/leads/abc#completeness");
    await mount();
    expect(isHidden(panel("documents"))).toBe(false);
    expect(scrolled).toEqual(["completeness"]);
  });

  it("смена хэша на странице (ссылка «К проверке» внутри карточки) переключает вкладку", async () => {
    Element.prototype.scrollIntoView = jest.fn();
    await mount({ panels: { ...PANELS, request: <a href="#completeness">К проверке</a> } });
    await click(tab("Запрос врачам"));
    await act(async () => {
      window.history.replaceState(null, "", "/dashboard/leads/abc#completeness");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(isHidden(panel("documents"))).toBe(false);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("показывает значки: число и точку «срочно»", async () => {
    await mount({
      badges: {
        overview: { dot: true, tone: "alert", label: "пора звонить" },
        chat: { count: 12, label: "сообщений" },
        request: { count: 2, tone: "warn", label: "не хватает обязательного" },
      },
    });
    expect(tab("Обзор").textContent).toContain("пора звонить");
    expect(tab("Переписка").textContent).toContain("12");
    expect(tab("Запрос врачам").textContent).toContain("2");
    expect(tab("Документы").textContent).toBe("Документы");
  });
});

describe("LeadWorkspace: правая панель", () => {
  const rail = () => container.querySelector("aside") as HTMLElement;
  const toggle = () =>
    Array.from(container.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes("панель")) as HTMLElement;

  it("на узком экране видна только под «Обзором»", async () => {
    await mount();
    expect(rail().textContent).toContain("панель: этап, метки");
    expect(rail().className).not.toContain("max-lg:hidden");
    await click(tab("Переписка"));
    expect(rail().className).toContain("max-lg:hidden");
    await click(tab("Обзор"));
    expect(rail().className).not.toContain("max-lg:hidden");
  });

  it("кнопка скрывает панель, запоминает выбор и возвращает её обратно", async () => {
    await mount();
    expect(toggle().textContent).toContain("Скрыть панель");
    await click(toggle());
    expect(document.documentElement.getAttribute(RAIL_ATTRIBUTE)).toBe("closed");
    expect(window.localStorage.getItem(RAIL_STORAGE_KEY)).toBe("closed");
    expect(toggle().textContent).toContain("Показать панель");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");

    await click(toggle());
    expect(document.documentElement.getAttribute(RAIL_ATTRIBUTE)).toBeNull();
    expect(window.localStorage.getItem(RAIL_STORAGE_KEY)).toBe("open");
  });

  it("подхватывает уже скрытую панель (атрибут поставил скрипт в <head>)", async () => {
    document.documentElement.setAttribute(RAIL_ATTRIBUTE, "closed");
    await mount();
    expect(toggle().textContent).toContain("Показать панель");
  });

  it("кнопка есть только на широком экране", async () => {
    await mount();
    expect(toggle().className).toContain("lg:flex");
    expect(toggle().className).toContain("hidden");
  });
});
