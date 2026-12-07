/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CallPanel } from "@/components/leads/patient-card/call-panel";
import type { CallBrief } from "@/lib/call-brief";
import type { CallLog, CallPlan } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

let container: HTMLDivElement;
let root: Root;
let fetchMock: jest.Mock;

const DAY = 86_400_000;
const dueTouch = () => new Date(Date.now() - DAY).toISOString();
const laterTouch = () => new Date(Date.now() + 3 * DAY).toISOString();

const PLAN: CallPlan = {
  purpose: "after_estimate",
  attempt: 1,
  note: "Убедиться, что пациент получил и понял ответ клиники",
  createdAt: "2026-12-05T08:00:00.000Z",
};

const BASE_BRIEF: CallBrief = {
  goal: "Выяснить, понятен ли ответ клиники, и договориться о шаге",
  opening: "Здравствуйте, это координатор Meditur HBG.",
  topics: [{ title: "Ответ клиники", points: ["Спросить, получилось ли прочитать"] }],
  questions: ["Что для вас сейчас главное?"],
  cautions: ["Цены называйте только из расчёта клиники."],
  source: "base",
  generatedAt: "2026-12-06T01:00:00.000Z",
  planKey: PLAN.createdAt,
};

const AI_BRIEF: CallBrief = {
  ...BASE_BRIEF,
  goal: "Узнать, обсудил ли пациент смету с семьёй",
  opening: "Салом, ман координатори Meditur HBG.",
  openingLanguage: "tg",
  source: "ai",
  model: "test-model",
};

function log(id: string, over: Partial<CallLog> = {}): CallLog {
  return {
    id,
    leadId: "lead1",
    at: "2026-12-04T09:30:00.000Z",
    attempt: 1,
    outcome: "thinking",
    summary: "Просит время",
    objections: ["price"],
    ...over,
  };
}

type Props = React.ComponentProps<typeof CallPanel>;
const baseProps: Props = {
  leadId: "lead1",
  stage: "estimate_sent",
  initialPlan: PLAN,
  initialNextTouch: dueTouch(),
  initialBrief: AI_BRIEF,
  initialLogs: [],
};

async function mount(props: Partial<Props> = {}) {
  await act(async () => {
    root.render(<CallPanel {...baseProps} {...props} />);
  });
}

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(data) });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mockRefresh.mockReset();
  fetchMock = jest.fn(() => jsonResponse({}));
  (globalThis as { fetch?: unknown }).fetch = fetchMock;
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes(label));
const radio = (label: string) =>
  Array.from(container.querySelectorAll('[role="radio"]')).find((b) => (b.textContent ?? "").includes(label)) as
    | HTMLElement
    | undefined;
const click = (el?: Element) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
async function type(el: Element | null, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const callsTo = (url: string, method?: string) =>
  fetchMock.mock.calls.filter(
    ([u, init]) => u === url && (method ? (init as RequestInit | undefined)?.method === method : true)
  );
const bodyOf = (call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string);

describe("CallPanel: показ", () => {
  it("ничего не показывает, если звонков нет и звонок не нужен", async () => {
    await mount({ stage: "new", initialPlan: null, initialBrief: null });
    expect(container.querySelector("#call")).toBeNull();
    expect(text()).toBe("");
  });

  it("показывает цель, начало разговора, вопросы и предостережения темы", async () => {
    await mount({ initialBrief: BASE_BRIEF, initialNextTouch: laterTouch() });
    // Звонок не сегодня: тема свёрнута, раскрывается по кнопке.
    expect(text()).not.toContain("Цель звонка");
    await click(button("Тема разговора"));
    expect(text()).toContain("Цель звонка");
    expect(text()).toContain(BASE_BRIEF.goal);
    expect(text()).toContain(BASE_BRIEF.opening);
    expect(text()).toContain("Спросить, получилось ли прочитать");
    expect(text()).toContain("Что для вас сейчас главное?");
    expect(text()).toContain("Осторожно");
    expect(text()).toContain("Цены называйте только из расчёта клиники.");
    expect(text()).toContain("базовая");
  });

  it("когда звонить пора, тема раскрыта сразу, с языком начала разговора и пометкой про переписку", async () => {
    await mount();
    expect(text()).toContain(AI_BRIEF.goal);
    expect(text()).toContain("(таджикский)");
    expect(text()).toContain("с учётом переписки");
    expect(text()).toContain("Позвонить после ответа клиники");
    expect(text()).toContain("Просрочено на 1 день");
  });

  it("в тексте нет названий сервисов", async () => {
    await mount({ initialLogs: [log("a")] });
    await click(button("Тема разговора"));
    expect(text()).not.toMatch(/gemini|google|mongo|render|evolution|webhook/i);
  });
});

describe("CallPanel: тема от ИИ", () => {
  it("не обращается к ИИ, если тема уже от ИИ", async () => {
    await mount({ initialBrief: AI_BRIEF });
    expect(callsTo("/api/leads/lead1/call/brief")).toHaveLength(0);
  });

  it("не обращается к ИИ, пока звонить рано", async () => {
    await mount({ initialBrief: BASE_BRIEF, initialNextTouch: laterTouch() });
    expect(callsTo("/api/leads/lead1/call/brief")).toHaveLength(0);
  });

  it("когда пора звонить и тема базовая, один раз просит ИИ и подставляет ответ", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ brief: AI_BRIEF, aiAvailable: true }));
    await mount({ initialBrief: BASE_BRIEF });
    const calls = callsTo("/api/leads/lead1/call/brief", "POST");
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0])).toEqual({ force: false });
    expect(text()).toContain(AI_BRIEF.goal);
    expect(text()).toContain("с учётом переписки");
  });

  it("если ИИ недоступен, автозапрос молча оставляет базовую тему и не повторяется", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ brief: BASE_BRIEF, aiAvailable: false }));
    await mount({ initialBrief: BASE_BRIEF });
    expect(text()).toContain(BASE_BRIEF.goal);
    expect(text()).not.toContain("ИИ сейчас недоступна");
    expect(callsTo("/api/leads/lead1/call/brief")).toHaveLength(1);
  });

  it("по кнопке обновляет тему принудительно и честно говорит, если ИИ недоступен", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ brief: BASE_BRIEF, aiAvailable: false }));
    await mount({ initialBrief: AI_BRIEF });
    await click(button("Обновить с ИИ"));
    const calls = callsTo("/api/leads/lead1/call/brief", "POST");
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0])).toEqual({ force: true });
    expect(text()).toContain("Подсказка ИИ сейчас недоступна");
  });
});

describe("CallPanel: запись итога", () => {
  it("до выбора исхода формы нет", async () => {
    await mount();
    expect(button("Записать итог")).toBeUndefined();
    expect(container.querySelector("#call-summary")).toBeNull();
  });

  it("отправляет исход, заметку, возражения и метку плана; рекомендованный срок не передаёт", async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse({
          entry: log("new", { outcome: "thinking", summary: "Обсудит с женой", objections: ["family"], at: new Date().toISOString() }),
          plan: { ...PLAN, purpose: "followup", createdAt: "2026-12-06T10:00:00.000Z" },
          nextTouch: laterTouch(),
          stage: "awaiting_decision",
          next: { note: "Узнать решение пациента", nextTouch: laterTouch() },
        });
      }
      // Сервер после записи отдаёт новый план, тему для него и журнал с новой записью.
      return jsonResponse({
        plan: { ...PLAN, purpose: "followup", createdAt: "2026-12-06T10:00:00.000Z" },
        nextTouch: laterTouch(),
        brief: BASE_BRIEF,
        logs: [log("new", { outcome: "thinking", summary: "Обсудит с женой", objections: ["family"], at: new Date().toISOString() })],
      });
    });
    await mount();
    await click(radio("Думает"));
    expect(radio("Думает")?.getAttribute("aria-checked")).toBe("true");
    expect(text()).toContain("Рекомендуем: через 3 дня");
    expect(text()).toContain("Ждём решения");

    await type(container.querySelector("#call-summary"), "Обсудит с женой");
    await click(button("Решает семья"));
    await click(button("Записать итог"));

    const [post] = callsTo("/api/leads/lead1/call", "POST");
    expect(post).toBeDefined();
    expect(bodyOf(post)).toEqual({
      outcome: "thinking",
      summary: "Обсудит с женой",
      objections: ["family"],
      planCreatedAt: PLAN.createdAt,
    });
    expect(text()).toContain("Итог записан: думает");
    expect(text()).toContain("Узнать решение пациента");
    expect(text()).toContain("История звонков");
    expect(text()).toContain("Обсудит с женой");
    expect(text()).toContain("решает семья");
    expect(mockRefresh).toHaveBeenCalled();
    // Форма сброшена для следующего звонка.
    expect(container.querySelector("#call-summary")).toBeNull();
  });

  it("выбранный срок уходит как конкретная дата", async () => {
    fetchMock.mockImplementation(() =>
      jsonResponse({ entry: log("n"), plan: { ...PLAN, createdAt: "2026-12-06T10:00:00.000Z" }, nextTouch: laterTouch(), stage: "estimate_sent", next: { note: "" } })
    );
    await mount();
    await click(radio("Просит перезвонить"));
    await click(radio("Через неделю"));
    await click(button("Записать итог"));
    const [post] = callsTo("/api/leads/lead1/call", "POST");
    const { nextTouch } = bodyOf(post);
    const diffDays = (Date.parse(nextTouch) - Date.now()) / DAY;
    expect(diffDays).toBeGreaterThan(6);
    expect(diffDays).toBeLessThan(8);
  });

  it("«Другая дата» без даты не отправляет итог", async () => {
    await mount();
    await click(radio("Нужны ответы"));
    await click(radio("Другая дата"));
    await click(button("Записать итог"));
    expect(text()).toContain("Выберите дату следующего звонка");
    expect(callsTo("/api/leads/lead1/call", "POST")).toHaveLength(0);
  });

  it("при отказе просит причину, не спрашивает срок и закрывает лид", async () => {
    fetchMock.mockImplementation(() =>
      jsonResponse({ entry: log("d", { outcome: "declined" }), plan: null, nextTouch: dueTouch(), stage: "declined", next: { note: "Лид закрыт как отказ" } })
    );
    await mount();
    await click(radio("Отказ"));
    expect(text()).toContain("Причина отказа");
    expect(text()).not.toContain("Когда позвонить в следующий раз");
    await type(container.querySelector("#call-declined-reason"), "Дорого");
    await click(button("Записать итог"));

    const [post] = callsTo("/api/leads/lead1/call", "POST");
    const body = bodyOf(post);
    expect(body.outcome).toBe("declined");
    expect(body.declinedReason).toBe("Дорого");
    expect(body.nextTouch).toBeUndefined();
    expect(text()).toContain("Лид закрыт как отказ");
    // Плана больше нет: ни темы, ни формы.
    expect(container.querySelector('[aria-label="Тема разговора"]')).toBeNull();
    expect(button("Записать итог")).toBeUndefined();
  });

  it("после третьего недозвона подсказывает написать в WhatsApp", async () => {
    await mount({ initialPlan: { ...PLAN, purpose: "retry", attempt: 3 } });
    await click(radio("Не дозвонился"));
    expect(text()).toContain("напишите пациенту в WhatsApp");
  });

  it("если итог уже записан в другой вкладке (409), показывает ошибку и подтягивает свежее состояние", async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? jsonResponse({ error: "Итог этого звонка уже записан. Обновите страницу.", code: "stale-plan" }, 409)
        : jsonResponse({ plan: { ...PLAN, createdAt: "2026-12-06T11:00:00.000Z" }, nextTouch: laterTouch(), brief: BASE_BRIEF, logs: [log("x")] })
    );
    await mount();
    await click(radio("Думает"));
    await click(button("Записать итог"));
    expect(text()).toContain("Итог этого звонка уже записан");
    // GET без метода: подтянули актуальный план и журнал.
    expect(fetchMock.mock.calls.some(([u, i]) => u === "/api/leads/lead1/call" && !(i as RequestInit | undefined)?.method)).toBe(true);
    expect(text()).toContain("Просит время");
  });

  it("двойное нажатие не отправляет итог дважды", async () => {
    let resolve: (v: unknown) => void = () => {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Promise((r) => {
            resolve = r;
          })
        : jsonResponse({})
    );
    await mount();
    await click(radio("Готов ехать"));
    const submit = button("Записать итог");
    await click(submit);
    await click(submit);
    expect(callsTo("/api/leads/lead1/call", "POST")).toHaveLength(1);
    await act(async () => {
      resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    });
  });
});

describe("CallPanel: форма итога сворачивается", () => {
  it("пока звонить рано, форма скрыта за кнопкой и открывается по ней", async () => {
    await mount({ initialNextTouch: laterTouch() });
    expect(radio("Думает")).toBeUndefined();
    await click(button("Записать итог звонка"));
    expect(radio("Думает")).toBeDefined();
    expect(button("Записать итог звонка")).toBeUndefined();
    await click(button("Свернуть"));
    expect(radio("Думает")).toBeUndefined();
  });

  it("когда звонить пора, форма раскрыта сразу и без кнопки «Свернуть»", async () => {
    await mount();
    expect(radio("Думает")).toBeDefined();
    expect(button("Свернуть")).toBeUndefined();
  });

  it("после записи итога форма снова свёрнута, а подтверждение видно", async () => {
    fetchMock.mockImplementation(() =>
      jsonResponse({ entry: log("n"), plan: { ...PLAN, createdAt: "2026-12-06T10:00:00.000Z" }, nextTouch: dueTouch(), stage: "estimate_sent", next: { note: "" } })
    );
    await mount();
    await click(radio("Думает"));
    await click(button("Записать итог"));
    expect(text()).toContain("Итог записан");
    expect(radio("Думает")).toBeUndefined();
    expect(button("Записать итог звонка")).toBeDefined();
  });
});

describe("CallPanel: звонок не запланирован и история", () => {
  it("для лида со сметой без плана предлагает назначить звонок", async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === "PUT"
        ? jsonResponse({ plan: PLAN, nextTouch: laterTouch() })
        : jsonResponse({ plan: PLAN, nextTouch: laterTouch(), brief: BASE_BRIEF, logs: [] })
    );
    await mount({ initialPlan: null, initialBrief: null });
    expect(text()).toContain("звонок не запланирован");
    expect(button("Записать итог")).toBeUndefined();

    await click(button("Позвонить завтра"));
    const [put] = callsTo("/api/leads/lead1/call", "PUT");
    expect(typeof bodyOf(put).nextTouch).toBe("string");
    expect(text()).toContain("Позвонить после ответа клиники");
    expect(text()).not.toContain("звонок не запланирован");
  });

  it("«Позвонить сегодня» не передаёт дату: срок берёт сервер", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ plan: PLAN, nextTouch: dueTouch(), brief: BASE_BRIEF, logs: [] }));
    await mount({ initialPlan: null, initialBrief: null });
    await click(button("Позвонить сегодня"));
    const [put] = callsTo("/api/leads/lead1/call", "PUT");
    expect(bodyOf(put)).toEqual({});
  });

  it("у закрытого лида с историей показывает только журнал", async () => {
    await mount({ stage: "declined", initialPlan: null, initialBrief: null, initialLogs: [log("a", { outcome: "declined" })] });
    expect(text()).toContain("История звонков");
    expect(text()).toContain("Отказ");
    expect(button("Позвонить")).toBeUndefined();
    expect(button("Записать итог")).toBeUndefined();
  });

  it("в истории сначала пять записей, остальные по кнопке", async () => {
    const logs = Array.from({ length: 7 }, (_, i) => log(`l${i}`, { summary: `запись-${i}` }));
    await mount({ initialLogs: logs });
    expect(text()).toContain("запись-4");
    expect(text()).not.toContain("запись-5");
    await click(button("Показать все (7)"));
    expect(text()).toContain("запись-6");
  });
});
