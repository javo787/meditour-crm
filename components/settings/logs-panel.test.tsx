/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { LogsPanel } from "@/components/settings/logs-panel";
import type { LogEntry } from "@/lib/ops-logs/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function entry(n: number, patch: Partial<LogEntry> = {}): LogEntry {
  return {
    id: `${String(1_764_489_600_000 + n).padStart(13, "0")}000000-${n.toString(16).padStart(8, "0")}`,
    ts: new Date(1_764_489_600_000 + n * 1000).toISOString(),
    source: "app",
    level: "info",
    message: `запись ${n}`,
    ...patch,
  };
}

const SOURCES = { app: { lastAt: null }, gateway: { lastAt: null }, guard: { lastAt: null } };

type Reply = { status: number; body: unknown };
type Handler = (url: URL, init?: RequestInit) => Reply;

function installFetch(handler: Handler) {
  const calls: { url: URL; init?: RequestInit }[] = [];
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
  return calls;
}

const page = (items: LogEntry[], extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { items, hasMore: false, truncated: false, sources: SOURCES, retentionDays: 3, ...extra },
});

async function mount() {
  await act(async () => {
    root.render(<LogsPanel />);
  });
}

const text = () => container.textContent ?? "";
const buttonByText = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined;

async function click(el: Element | undefined | null) {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function typeInto(input: HTMLInputElement | null, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  jest.useRealTimers();
});

describe("LogsPanel: замок", () => {
  it("без доступа показывает только форму пароля и никаких записей", async () => {
    installFetch(() => ({ status: 401, body: { locked: true, configured: true } }));
    await mount();
    expect(text()).toContain("Раздел для администратора");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(container.querySelector("ol")).toBeNull();
  });

  it("при первом заходе не говорит, что доступ «истёк»: человек его ещё не получал", async () => {
    installFetch(() => ({ status: 401, body: { locked: true, configured: true } }));
    await mount();
    expect(text()).not.toContain("истекло");
  });

  it("если раздел не настроен, объясняет причину и формы пароля нет", async () => {
    installFetch(() => ({ status: 503, body: { locked: true, configured: false, reason: "same" } }));
    await mount();
    expect(text()).toContain("совпадает с паролем входа");
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("неверный пароль: сообщение об ошибке, записи не показываются", async () => {
    installFetch((url) =>
      url.pathname.endsWith("/unlock")
        ? { status: 401, body: { error: "wrong_password" } }
        : { status: 401, body: { locked: true } },
    );
    await mount();
    await typeInto(container.querySelector('input[type="password"]'), "не тот пароль");
    await click(buttonByText("Открыть"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Неверный пароль.");
    expect(container.querySelector("ol")).toBeNull();
  });

  it("слишком много попыток: говорит, через сколько минут повторить", async () => {
    installFetch((url) =>
      url.pathname.endsWith("/unlock")
        ? { status: 429, body: { error: "rate_limited", retryAfterSec: 600 } }
        : { status: 401, body: {} },
    );
    await mount();
    await typeInto(container.querySelector('input[type="password"]'), "что-то");
    await click(buttonByText("Открыть"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("через 10 мин");
  });

  it("верный пароль открывает ленту; пароль уходит одним запросом в теле, а не в адресе", async () => {
    let unlocked = false;
    const calls = installFetch((url) => {
      if (url.pathname.endsWith("/unlock")) {
        unlocked = true;
        return { status: 200, body: { ok: true } };
      }
      return unlocked ? page([entry(2), entry(1)]) : { status: 401, body: {} };
    });
    await mount();
    await typeInto(container.querySelector('input[type="password"]'), "верный пароль 123");
    await click(buttonByText("Открыть"));

    expect(text()).toContain("запись 2");
    expect(text()).toContain("запись 1");
    const unlockCall = calls.find((c) => c.url.pathname.endsWith("/unlock"));
    expect(unlockCall?.init?.method).toBe("POST");
    expect(JSON.parse(String(unlockCall?.init?.body))).toEqual({ password: "верный пароль 123" });
    expect(unlockCall?.url.search).toBe("");
    // пароль не остаётся в форме
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("«Закрыть доступ» гасит куку и убирает записи с экрана", async () => {
    const calls = installFetch((url) => (url.pathname.endsWith("/lock") ? { status: 200, body: { ok: true } } : page([entry(1)])));
    await mount();
    expect(text()).toContain("запись 1");
    await click(buttonByText("Закрыть доступ"));
    expect(calls.some((c) => c.url.pathname.endsWith("/lock") && c.init?.method === "POST")).toBe(true);
    expect(text()).not.toContain("запись 1");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("когда доступ истёк посреди работы, возвращает к паролю и стирает записи", async () => {
    let expired = false;
    installFetch(() => (expired ? { status: 401, body: { locked: true } } : page([entry(1)])));
    await mount();
    expect(text()).toContain("запись 1");
    expired = true;
    await click(buttonByText("Обновить"));
    expect(text()).toContain("Время доступа истекло");
    expect(text()).not.toContain("запись 1");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
  });

  it("после «Закрыть доступ» новая блокировка снова без пометки об истечении", async () => {
    let locked = false;
    installFetch((url) => {
      if (url.pathname.endsWith("/lock")) {
        locked = true;
        return { status: 200, body: { ok: true } };
      }
      return locked ? { status: 401, body: { locked: true } } : page([entry(1)]);
    });
    await mount();
    await click(buttonByText("Закрыть доступ"));
    expect(text()).not.toContain("истекло");
  });
});

describe("LogsPanel: лента", () => {
  it("показывает записи, подписи источников и время последних записей", async () => {
    installFetch(() =>
      page([entry(3, { source: "gateway", level: "error", message: "упала связь" }), entry(2, { source: "guard" }), entry(1)], {
        sources: {
          app: { lastAt: new Date(Date.now() - 120_000).toISOString() },
          gateway: { lastAt: null },
          guard: { lastAt: null },
        },
      }),
    );
    await mount();
    const rows = Array.from(container.querySelectorAll("ol > li")).map((li) => li.textContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("упала связь");
    expect(rows[0]).toContain("связь");
    expect(rows[1]).toContain("сторож");
    expect(text()).toContain("Приложение: 2 минуты назад");
    expect(text()).toContain("Канал связи: записей нет");
  });

  it("смена фильтров перезагружает ленту с нужными параметрами", async () => {
    const calls = installFetch(() => page([entry(1)]));
    await mount();
    await click(buttonByText("Канал связи"));
    const last = () => calls[calls.length - 1].url.searchParams;
    expect(last().get("source")).toBe("gateway");

    const select = container.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "error";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(last().get("level")).toBe("error");
    expect(last().get("source")).toBe("gateway");
  });

  it("поиск отправляется с задержкой, а не на каждую букву", async () => {
    jest.useFakeTimers();
    const calls = installFetch(() => page([entry(1)]));
    await mount();
    const before = calls.length;
    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    await typeInto(input, "бо");
    await typeInto(input, "бом");
    await typeInto(input, "бомба");
    expect(calls.length).toBe(before);
    await act(async () => {
      jest.advanceTimersByTime(450);
    });
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1].url.searchParams.get("q")).toBe("бомба");
  });

  it("«Показать более ранние» дописывает записи ниже без повторов", async () => {
    const calls = installFetch((url) =>
      url.searchParams.get("before")
        ? page([entry(2), entry(1)], { hasMore: false, sources: null })
        : page([entry(4), entry(3), entry(2)], { hasMore: true }),
    );
    await mount();
    await click(buttonByText("Показать более ранние"));
    const older = calls[calls.length - 1].url.searchParams;
    expect(older.get("before")).toBe(entry(2).id); // курсор — последняя показанная запись
    const rows = Array.from(container.querySelectorAll("ol > li")).map((li) => li.textContent ?? "");
    expect(rows).toHaveLength(4); // «запись 2» не задвоилась
    expect(rows[3]).toContain("запись 1");
    expect(buttonByText("Показать более ранние")).toBeUndefined();
  });

  it("«Следить» подтягивает новые записи сверху по курсору самой свежей", async () => {
    jest.useFakeTimers();
    const calls = installFetch((url) =>
      url.searchParams.get("after") ? page([entry(6), entry(5)], { sources: null }) : page([entry(4), entry(3)]),
    );
    await mount();
    await click(buttonByText("Следить"));
    await act(async () => {
      jest.advanceTimersByTime(5100);
    });
    expect(calls[calls.length - 1].url.searchParams.get("after")).toBe(entry(4).id);
    const rows = Array.from(container.querySelectorAll("ol > li")).map((li) => li.textContent ?? "");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain("запись 6");
    expect(rows[3]).toContain("запись 3");
  });

  it("если новых записей набралось больше страницы, загружает ленту заново", async () => {
    jest.useFakeTimers();
    let fresh = false;
    const calls = installFetch((url) => {
      if (url.searchParams.get("after")) {
        fresh = true;
        return page([entry(9)], { truncated: true, sources: null });
      }
      return fresh ? page([entry(9), entry(8)]) : page([entry(2), entry(1)]);
    });
    await mount();
    await click(buttonByText("Следить"));
    await act(async () => {
      jest.advanceTimersByTime(5100);
    });
    const last = calls[calls.length - 1].url.searchParams;
    expect(last.get("after")).toBeNull(); // вторая загрузка — «с чистого листа»
    expect(text()).toContain("запись 8");
    expect(text()).not.toContain("запись 1");
  });

  it("копирует показанное одним куском и подтверждает", async () => {
    installFetch(() => page([entry(2, { level: "warn", message: "второе" }), entry(1, { message: "первое" })]));
    const writeText = jest.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mount();
    await click(buttonByText("Копировать"));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied.split("\n")).toEqual([
      "2025-11-30T08:00:01.000Z [app] [INFO] первое",
      "2025-11-30T08:00:02.000Z [app] [WARN] второе",
    ]);
    expect(buttonByText("Скопировано")).toBeDefined();
  });

  it("при сбое сети первой загрузки не зависает на «Проверяем доступ»: сообщение и кнопка «Повторить»", async () => {
    let online = false;
    installFetch(() => {
      if (!online) throw new Error("offline");
      return page([entry(1)]);
    });
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Не удалось связаться с сервером");
    expect(text()).not.toContain("Проверяем доступ");
    expect(container.querySelector('input[type="password"]')).toBeNull(); // раздел не выдаём за «закрытый»

    online = true;
    await click(buttonByText("Повторить"));
    expect(text()).toContain("запись 1");
  });

  it("сбой сервера (500) на первой загрузке тоже ведёт к «Повторить», а не к пустой ленте", async () => {
    installFetch(() => ({ status: 500, body: { error: "Не удалось прочитать журнал" } }));
    await mount();
    expect(buttonByText("Повторить")).toBeDefined();
    expect(container.querySelector("ol")).toBeNull();
  });

  it("сбой при обновлении уже открытой ленты не стирает показанное, а добавляет сообщение", async () => {
    let broken = false;
    installFetch(() => (broken ? { status: 500, body: {} } : page([entry(1)])));
    await mount();
    broken = true;
    await click(buttonByText("Обновить"));
    expect(text()).toContain("запись 1");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Не удалось загрузить журнал");
  });

  it("пустой список и пустой результат поиска объясняются по-разному", async () => {
    installFetch(() => page([]));
    await mount();
    expect(text()).toContain("Записей пока нет.");
    await typeInto(container.querySelector('input[type="search"]'), "нет такого");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(text()).toContain("По выбранным условиям записей нет.");
  });
});
