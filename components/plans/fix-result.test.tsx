/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { FixResultNotice } from "@/components/plans/fix-result";
import type { PlanFixOutcome } from "@/lib/plans/fix-shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const outcome: PlanFixOutcome = {
  changes: [
    {
      path: "clinics[1].doctor",
      label: "Клиника «Manipal» · врач",
      before: "Dr. Khushbu Goel",
      after: "Dr. Rajni Farmania",
      reason: "Врач взят из строки письма под описанием Manipal.",
    },
    { path: "included[2]", label: "Что включено", before: "Обследования, связанные с трансплантацией", after: "(удалено)", reason: "К неврологии не относится." },
  ],
  unresolved: [{ message: "BLK: Дели или Гуруграм", reason: "письмо называет два города, выбор за вами" }],
  resolved: 2,
  remaining: 1,
};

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
const render = (props: Partial<React.ComponentProps<typeof FixResultNotice>> = {}) =>
  act(() => root.render(<FixResultNotice outcome={outcome} canUndo onUndo={() => undefined} onClose={() => undefined} {...props} />));
const button = (text: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
const click = (el: Element | undefined) => {
  if (!el) throw new Error("element not found");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

describe("FixResultNotice", () => {
  it("lists every change as was → became with the reason, and the count of fixed warnings", () => {
    render();
    const text = container.textContent ?? "";
    expect(text).toContain("ИИ внёс правки: 2");
    expect(text).toContain("Предупреждений исправлено: 2 из 3");
    expect(text).toContain("Клиника «Manipal» · врач");
    expect(text).toContain("Dr. Khushbu Goel");
    expect(text).toContain("Dr. Rajni Farmania");
    expect(text).toContain("Врач взят из строки письма");
    expect(text).toContain("(удалено)");
  });

  it("says what is left for the person to decide", () => {
    render();
    expect(container.textContent).toContain("Решить нужно вам:");
    expect(container.textContent).toContain("BLK: Дели или Гуруграм");
    expect(container.textContent).toContain("выбор за вами");
  });

  it("offers undo only while the plan has not been edited since", () => {
    const onUndo = jest.fn();
    render({ onUndo });
    click(button("Отменить исправление"));
    expect(onUndo).toHaveBeenCalledTimes(1);

    render({ canUndo: false });
    expect(button("Отменить исправление")).toBeUndefined();
  });

  it("closes", () => {
    const onClose = jest.fn();
    render({ onClose });
    click(button("Скрыть"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("when nothing could be fixed, says so and shows only what needs a human", () => {
    render({ outcome: { changes: [], unresolved: outcome.unresolved, resolved: 0, remaining: 1 } });
    expect(container.textContent).toContain("Автоматически исправить не удалось");
    expect(container.textContent).toContain("Дели или Гуруграм");
    expect(button("Отменить исправление")).toBeUndefined();
    expect(container.textContent).not.toContain("ИИ внёс правки");
  });
});
