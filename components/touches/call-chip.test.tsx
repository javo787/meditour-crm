/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CallChip } from "@/components/touches/touches-board";
import type { Lead } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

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

// Вымышленный лид: реальных данных пациентов в тестах нет.
function lead(over: Partial<Lead> = {}): Lead {
  return {
    id: "lead42",
    name: "Тестовый Пациент",
    phone: "+992000000000",
    stage: "estimate_sent",
    nextTouch: "2026-12-07T18:59:59.999Z",
    callPlan: { purpose: "after_estimate", attempt: 1, createdAt: "2026-12-06T08:00:00.000Z" },
    ...over,
  } as Lead;
}

async function render(el: React.ReactElement) {
  await act(async () => {
    root.render(el);
  });
}

describe("CallChip", () => {
  it("без плана звонка ничего не показывает", async () => {
    await render(<CallChip lead={lead({ callPlan: undefined })} selecting={false} />);
    expect(container.innerHTML).toBe("");
  });

  it("показывает, зачем звоним, и ведёт к теме разговора в карточке", async () => {
    await render(<CallChip lead={lead()} selecting={false} />);
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("Позвонить после ответа клиники");
    expect(link?.getAttribute("href")).toBe("/dashboard/leads/lead42#call");
  });

  it("для повторного звонка называет номер попытки", async () => {
    await render(
      <CallChip
        lead={lead({ callPlan: { purpose: "retry", attempt: 2, createdAt: "2026-12-06T08:00:00.000Z" } })}
        selecting={false}
      />
    );
    expect(container.textContent).toBe("Повторный звонок, попытка 2");
  });

  it("в режиме выбора строк это просто метка без ссылки", async () => {
    await render(<CallChip lead={lead()} selecting />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("Позвонить после ответа клиники");
  });
});
