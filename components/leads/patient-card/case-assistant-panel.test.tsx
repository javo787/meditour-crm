/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CaseAssistantPanel } from "@/components/leads/patient-card/case-assistant-panel";
import { COMPLETENESS_EVENT } from "@/components/leads/patient-card/completeness-panel";
import { DOCUMENTS_CHANGED_EVENT } from "@/lib/ui-events";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(initialMissing?: string[]) {
  await act(async () => {
    root.render(<CaseAssistantPanel leadId="lead1" initialMessages={[]} initialMissing={initialMissing} />);
  });
}

const banner = () => container.querySelector('[role="status"]');

describe("CaseAssistantPanel: предупреждение о полноте", () => {
  it("без проверки или когда всё есть — предупреждения нет", async () => {
    await mount();
    expect(banner()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount([]);
    expect(banner()).toBeNull();
  });

  it("если не хватает обязательного — называет что, не блокирует и ведёт к проверке", async () => {
    await mount(["Свежие обследования и анализы", "Чего пациент ждёт от лечения"]);
    expect(banner()?.textContent).toContain("Свежие обследования и анализы; Чего пациент ждёт от лечения");
    expect(banner()?.textContent).toContain("Не хватает:");
    expect(banner()?.textContent).not.toContain("Запрос можно сформировать");
    expect(banner()?.querySelector('a[href="#completeness"]')).not.toBeNull();
    // поле ввода запроса остаётся доступным
    expect(container.querySelector("textarea")?.hasAttribute("disabled")).toBe(false);
  });

  it("обновляется по событию от панели полноты: появляется и исчезает без перезагрузки", async () => {
    await mount([]);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(COMPLETENESS_EVENT, { detail: { missingRequired: ["Точный диагноз"] } }));
    });
    expect(banner()?.textContent).toContain("Точный диагноз");

    await act(async () => {
      window.dispatchEvent(new CustomEvent(COMPLETENESS_EVENT, { detail: { missingRequired: [] } }));
    });
    expect(banner()).toBeNull();
  });
});

describe("CaseAssistantPanel: фото ещё читаются", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  const send = async (text: string) => {
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  };

  it("ответ 409 показывается как просьба подождать, текст остаётся в поле, «Документы» обновляются", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: "Документы ещё читаются: 2.", code: "documents-reading" }),
    }) as unknown as typeof fetch;
    const changed = jest.fn();
    window.addEventListener(DOCUMENTS_CHANGED_EVENT, changed);

    await mount();
    await send("Составь запрос");
    window.removeEventListener(DOCUMENTS_CHANGED_EVENT, changed);

    expect(container.textContent).toContain("Документы ещё читаются: 2.");
    expect(container.querySelector(".text-destructive")).toBeNull();
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Составь запрос");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("обычная ошибка остаётся красной и «Документы» не трогает", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ error: "Не удалось сгенерировать документ" }),
    }) as unknown as typeof fetch;
    const changed = jest.fn();
    window.addEventListener(DOCUMENTS_CHANGED_EVENT, changed);

    await mount();
    await send("Составь запрос");
    window.removeEventListener(DOCUMENTS_CHANGED_EVENT, changed);

    expect(container.querySelector(".text-destructive")?.textContent).toContain("Не удалось сгенерировать");
    expect(changed).not.toHaveBeenCalled();
  });
});
