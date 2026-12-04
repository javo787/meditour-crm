/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CaseAssistantPanel } from "@/components/leads/patient-card/case-assistant-panel";
import { COMPLETENESS_EVENT } from "@/components/leads/patient-card/completeness-panel";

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
    expect(banner()?.textContent).toContain("Запрос можно сформировать");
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
