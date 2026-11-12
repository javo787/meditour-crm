/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ALL_FIXES, WarningsPanel, fixKey } from "@/components/plans/warnings-panel";
import type { PlanWarning } from "@/lib/plans/schema";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doctor: PlanWarning = {
  code: "clinic-doctor-mismatch",
  level: "warn",
  message: "У клиники «Manipal» в плане врач «Dr. Khushbu Goel», а в письме — «Dr. Rajni Farmania»",
  path: "clinics[1].doctor",
};
const verified: PlanWarning = { code: "clinics-unverified", level: "warn", message: "Врачи и клиники не проверены по сайтам клиник" };
const transplant: PlanWarning = {
  code: "letter-issue",
  level: "warn",
  message: "В перечне включённых услуг ошибочно упомянуты обследования, связанные с трансплантацией",
};
const city: PlanWarning = { code: "letter-issue", level: "warn", message: "Для госпиталя BLK в описании указан Дели, а в таблице — Гуруграм" };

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

const render = (props: Partial<React.ComponentProps<typeof WarningsPanel>> = {}) =>
  act(() => root.render(<WarningsPanel warnings={[doctor, verified, transplant]} onJump={() => undefined} {...props} />));
const buttons = (text: string) => Array.from(container.querySelectorAll("button")).filter((b) => b.textContent?.includes(text));
const click = (el: Element | undefined) => {
  if (!el) throw new Error("element not found");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

describe("WarningsPanel: AI fix buttons", () => {
  it("shows no fix buttons without a handler", () => {
    render();
    expect(buttons("Исправить")).toHaveLength(0);
  });

  it("puts «Исправить» only on warnings the AI can fix, not on «не проверены по сайтам»", () => {
    render({ onFix: jest.fn() });
    const fixButtons = buttons("Исправить").filter((b) => b.textContent === "Исправить");
    expect(fixButtons).toHaveLength(2); // врач и пометка о письме; «клиники не проверены» — решает человек
    const rows = Array.from(container.querySelectorAll("li"));
    const verifiedRow = rows.find((li) => li.textContent?.includes("не проверены по сайтам"));
    expect(verifiedRow?.querySelector("button + div button")).toBeNull();
  });

  it("fixes one warning without jumping to its section", () => {
    const onFix = jest.fn();
    const onJump = jest.fn();
    render({ onFix, onJump });
    const row = Array.from(container.querySelectorAll("li")).find((li) => li.textContent?.includes("Manipal"));
    click(Array.from(row!.querySelectorAll("button")).find((b) => b.textContent === "Исправить"));
    expect(onFix).toHaveBeenCalledWith([doctor], fixKey(doctor));
    expect(onJump).not.toHaveBeenCalled();
  });

  it("still jumps to the section when the message itself is pressed", () => {
    const onJump = jest.fn();
    render({ onFix: jest.fn(), onJump });
    click(Array.from(container.querySelectorAll("li button")).find((b) => b.textContent?.includes("Manipal")));
    expect(onJump).toHaveBeenCalledWith("clinics");
  });

  it("offers «Исправить всё (N)» for two or more fixable warnings and sends exactly those", () => {
    const onFix = jest.fn();
    render({ onFix });
    const all = buttons("Исправить всё");
    expect(all).toHaveLength(1);
    expect(all[0].textContent).toContain("(2)");
    click(all[0]);
    expect(onFix).toHaveBeenCalledWith([doctor, transplant], ALL_FIXES);
  });

  it("has no «Исправить всё» when only one warning is fixable", () => {
    render({ warnings: [doctor, verified], onFix: jest.fn() });
    expect(buttons("Исправить всё")).toHaveLength(0);
    expect(buttons("Исправить")).toHaveLength(1);
  });

  it("shows progress on the pressed warning and blocks every button meanwhile", () => {
    render({ warnings: [doctor, transplant, city], onFix: jest.fn(), fixing: fixKey(doctor) });
    expect(buttons("Исправляю…")).toHaveLength(1);
    for (const b of [...buttons("Исправить"), ...buttons("Исправляю…")]) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows «Исправляю…» on the «all» button while fixing everything", () => {
    render({ warnings: [doctor, transplant, city], onFix: jest.fn(), fixing: ALL_FIXES });
    expect(buttons("Исправить всё")).toHaveLength(0);
    expect(buttons("Исправляю…").length).toBeGreaterThanOrEqual(1);
  });

  it("disables the buttons when fixing is not allowed (generation running, version conflict)", () => {
    render({ onFix: jest.fn(), fixDisabled: true });
    for (const b of [...buttons("Исправить")]) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("does not ask for more than twelve warnings at once", () => {
    const many: PlanWarning[] = Array.from({ length: 15 }, (_, i) => ({ code: "letter-issue", level: "warn", message: `Пометка ${i}` }));
    const onFix = jest.fn();
    render({ warnings: many, onFix });
    expect(buttons("Исправить всё")[0].textContent).toContain("(12)");
    click(buttons("Исправить всё")[0]);
    expect(onFix.mock.calls[0][0]).toHaveLength(12);
  });
});
