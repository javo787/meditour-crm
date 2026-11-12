/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PlanEditor } from "@/components/plans/plan-editor";
import { newPlanOptions } from "@/lib/plans/defaults";
import type { PlanContent, PlanWarning, TreatmentPlan } from "@/lib/plans/schema";
import { fictionalContent } from "@/lib/plans/test-fixtures";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }) }));
jest.mock("next/link", () => {
  const React = jest.requireActual("react");
  return { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: unknown }) => React.createElement("a", { href, ...rest }, children) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doctorWarning: PlanWarning = {
  code: "clinic-doctor-mismatch",
  level: "warn",
  message: "У клиники «Manipal» в плане врач «Dr. Khushbu Goel», а в письме — «Dr. Rajni Farmania»",
  path: "clinics[1].doctor",
};
const verifiedWarning: PlanWarning = { code: "clinics-unverified", level: "warn", message: "Врачи и клиники не проверены по сайтам клиник" };

const planWith = (over: Partial<TreatmentPlan> = {}): TreatmentPlan => ({
  id: "p1",
  leadId: null,
  version: 4,
  status: "draft",
  source: { text: "Dear Sir/Madam. The letter text is long enough to be a real letter for the plan.", kind: "paste", sha256: "x" },
  content: fictionalContent(),
  options: newPlanOptions(),
  warnings: [doctorWarning, verifiedWarning],
  generation: { state: "done" },
  createdBy: "tester",
  createdAt: "2026-10-29T08:00:00.000Z",
  updatedAt: "2026-10-29T08:00:00.000Z",
  ...over,
});

interface Call {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

let container: HTMLDivElement;
let root: Root;
let calls: Call[];
let server: TreatmentPlan;
let fixResponse: { status: number; body: unknown };

function installFetch() {
  calls = [];
  global.fetch = jest.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method, body });
    const reply = (status: number, data: unknown) => ({ status, ok: status < 400, json: async () => data }) as unknown as Response;
    if (url === "/api/plans/p1/fix") return reply(fixResponse.status, fixResponse.body);
    if (url === "/api/plans/p1" && method === "PATCH") {
      server = { ...server, content: (body?.content as PlanContent) ?? server.content, version: (body?.version as number) + 1 };
      return reply(200, { plan: server });
    }
    if (url === "/api/plans/p1" && method === "GET") return reply(200, { plan: server });
    return reply(404, {});
  }) as unknown as typeof fetch;
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const text = () => container.textContent ?? "";
const buttons = (label: string) => Array.from(container.querySelectorAll("button")).filter((b) => b.textContent?.includes(label));
const click = async (el: Element | undefined) => {
  if (!el) throw new Error("element not found");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
};
const fixCalls = () => calls.filter((c) => c.url.endsWith("/fix"));

function fixed(): { content: PlanContent; response: unknown } {
  const content = fictionalContent();
  content.clinics[1].doctor = "Dr. Rajni Farmania";
  return {
    content,
    response: {
      plan: planWith({ version: 5, content, warnings: [verifiedWarning] }),
      changes: [{ path: "clinics[1].doctor", label: "Клиника «Manipal» · врач", before: "Dr. Khushbu Goel", after: "Dr. Rajni Farmania", reason: "Врач взят из письма" }],
      unresolved: [],
      resolved: 1,
      remaining: 0,
    },
  };
}

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  server = planWith();
  fixResponse = { status: 200, body: fixed().response };
  installFetch();
  await act(async () => root.render(<PlanEditor planId="p1" />));
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("plan editor: «Исправить» in «Нужно проверить»", () => {
  it("offers the fix only for the warning the AI can fix", () => {
    expect(text()).toContain("Manipal");
    expect(buttons("Исправить").filter((b) => b.textContent === "Исправить")).toHaveLength(1);
    expect(text()).toContain("не проверены по сайтам");
  });

  it("sends the version the person sees and the chosen warning, then shows what the AI changed", async () => {
    await click(buttons("Исправить")[0]);

    expect(fixCalls()).toHaveLength(1);
    expect(fixCalls()[0].method).toBe("POST");
    expect(fixCalls()[0].body).toEqual({ version: 4, warnings: [doctorWarning] });

    expect(text()).toContain("ИИ внёс правки: 1");
    expect(text()).toContain("Dr. Rajni Farmania");
    expect(text()).toContain("Врач взят из письма");
    expect(text()).not.toContain("У клиники «Manipal» в плане врач"); // предупреждение ушло из списка
    expect(buttons("Исправить").filter((b) => b.textContent === "Исправить")).toHaveLength(0);
    expect(buttons("Отменить исправление")).toHaveLength(1);
  });

  it("undo puts the previous content back through the normal autosave", async () => {
    const original = JSON.parse(JSON.stringify(server.content));
    await click(buttons("Исправить")[0]);
    server = planWith({ version: 5, content: fixed().content, warnings: [verifiedWarning] }); // как на сервере после исправления

    await click(buttons("Отменить исправление")[0]);
    expect(text()).not.toContain("ИИ внёс правки");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1700)); // автосохранение срабатывает через 1,5 с
    });
    await flush();

    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body?.version).toBe(5);
    expect(patches[0].body?.content).toEqual(original);
  });

  it("shows the server's explanation and leaves the plan alone when the fix is refused", async () => {
    fixResponse = { status: 422, body: { error: "Исправление создало бы новую ошибку («Сумма 9 999 не найдена»), поэтому не применено.", code: "worse" } };
    await click(buttons("Исправить")[0]);
    expect(text()).toContain("Исправление создало бы новую ошибку");
    expect(text()).toContain("У клиники «Manipal» в плане врач"); // предупреждение осталось
    expect(buttons("Исправить").filter((b) => b.textContent === "Исправить")).toHaveLength(1); // можно попробовать ещё раз
    expect(buttons("Отменить исправление")).toHaveLength(0);
  });

  it("says plainly when the AI could not fix anything and what is left for the person", async () => {
    fixResponse = {
      status: 200,
      body: {
        plan: planWith(),
        changes: [],
        unresolved: [{ message: "BLK: Дели или Гуруграм", reason: "письмо называет два города" }],
        resolved: 0,
        remaining: 1,
      },
    };
    await click(buttons("Исправить")[0]);
    expect(text()).toContain("Автоматически исправить не удалось");
    expect(text()).toContain("письмо называет два города");
    expect(text()).toContain("У клиники «Manipal» в плане врач"); // план не менялся
    expect(buttons("Отменить исправление")).toHaveLength(0);
  });

  it("reports a version conflict instead of silently overwriting", async () => {
    fixResponse = { status: 409, body: { error: "План изменён — обновите страницу и повторите", code: "conflict" } };
    await click(buttons("Исправить")[0]);
    expect(text()).toContain("План изменён");
  });

  it("reports a network failure", async () => {
    (global.fetch as jest.Mock).mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    // первый вызов fetch после загрузки — это сохранение/исправление; имитируем обрыв именно на исправлении
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url === "/api/plans/p1/fix") throw new Error("offline");
      return { status: 200, ok: true, json: async () => ({ plan: server }) } as unknown as Response;
    });
    await click(buttons("Исправить")[0]);
    expect(text()).toContain('Нет связи с сервером. Проверьте подключение и попробуйте ещё раз.');
    expect(buttons("Исправляю…")).toHaveLength(0); // экран не завис в ожидании
    expect(buttons("Исправить").filter((b) => b.textContent === "Исправить")).toHaveLength(1); // можно повторить
  });
});
