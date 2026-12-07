/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ChatPanel } from "@/components/leads/patient-card/chat-panel";
import type { ChatMessage } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom не считает раскладку: высоты задаём сами и ведём «окно просмотра» вручную.
const layout = { scrollHeight: 1000, clientHeight: 300 };
const observers: Array<{ cb: () => void; disconnected: boolean }> = [];

class FakeResizeObserver {
  entry = { cb: () => {}, disconnected: false };
  constructor(cb: () => void) {
    this.entry.cb = cb;
    observers.push(this.entry);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    this.entry.disconnected = true;
  }
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => layout.scrollHeight });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => layout.clientHeight });
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
});
afterAll(() => {
  delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
  delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
});

beforeEach(() => {
  layout.scrollHeight = 1000;
  layout.clientHeight = 300;
  observers.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  (globalThis as { fetch?: unknown }).fetch = jest.fn();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// Вымышленная переписка.
const msg = (id: string, from: ChatMessage["from"], text: string): ChatMessage =>
  ({ id, from, text, at: "2026-12-05T09:00:00.000Z" }) as ChatMessage;
const MESSAGES = [msg("1", "patient", "Здравствуйте"), msg("2", "ai", "Добрый день"), msg("3", "patient", "Есть вопрос")];

async function mount(props: Partial<React.ComponentProps<typeof ChatPanel>> = {}) {
  await act(async () => {
    root.render(<ChatPanel leadId="lead1" initialMessages={MESSAGES} initialAiPaused={false} {...props} />);
  });
}
const viewport = () => container.querySelector("[data-radix-scroll-area-viewport]") as HTMLElement;
const runObservers = () =>
  act(async () => {
    observers.filter((o) => !o.disconnected).forEach((o) => o.cb());
  });

describe("ChatPanel: прокрутка", () => {
  it("открывается на последнем сообщении", async () => {
    await mount();
    expect(viewport().scrollTop).toBe(1000);
  });

  it("когда вкладка показывается и размер меняется, снова прижимается к низу", async () => {
    await mount();
    layout.scrollHeight = 1400;
    viewport().scrollTop = 0;
    await runObservers();
    expect(viewport().scrollTop).toBe(1400);
  });

  it("если координатор прокрутил вверх, его не сдёргивает вниз", async () => {
    await mount();
    viewport().scrollTop = 200; // до низа далеко: 1000 - 200 - 300 = 500
    await act(async () => {
      viewport().dispatchEvent(new Event("scroll"));
    });
    layout.scrollHeight = 1400;
    await runObservers();
    expect(viewport().scrollTop).toBe(200);
  });

  it("после отправки своего сообщения возвращается вниз, даже если читали выше", async () => {
    (globalThis as { fetch?: unknown }).fetch = jest.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({ message: msg("4", "coordinator", "Отправлено") }) })
    );
    await mount();
    viewport().scrollTop = 100;
    await act(async () => {
      viewport().dispatchEvent(new Event("scroll"));
    });
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "Отправлено");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    layout.scrollHeight = 1200;
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("Отправлено");
    expect(viewport().scrollTop).toBe(1200);
  });

  it("отключает наблюдателя при размонтировании", async () => {
    await mount();
    act(() => root.unmount());
    expect(observers.filter((o) => !o.disconnected)).toHaveLength(0);
    root = createRoot(container);
  });
});

describe("ChatPanel: состояние", () => {
  it("показывает, кто ведёт диалог", async () => {
    await mount();
    expect(container.textContent).toContain("ИИ ведёт диалог");
    expect(container.textContent).toContain("Остановить ИИ");
  });

  it("на паузе пишет, что отвечает координатор", async () => {
    await mount({ initialAiPaused: true });
    expect(container.textContent).toContain("ИИ на паузе: отвечает координатор");
    expect(container.textContent).toContain("Возобновить ИИ");
  });

  it("без сообщений не оставляет пустую рамку", async () => {
    await mount({ initialMessages: [] });
    expect(container.textContent).toContain("Сообщений пока нет");
  });
});
