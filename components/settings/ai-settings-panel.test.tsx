/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { AiSettingsPanel } from "@/components/settings/ai-settings-panel";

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

const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]');

async function mount(fetchImpl: jest.Mock) {
  global.fetch = fetchImpl as unknown as typeof fetch;
  await act(async () => {
    root.render(<AiSettingsPanel />);
  });
}

const okJson = (data: unknown) => ({ ok: true, json: async () => data });

describe("AiSettingsPanel", () => {
  it("показывает выключенный кэш; у переключателя есть доступное имя", async () => {
    await mount(jest.fn(async () => okJson({ promptCacheEnabled: false })));

    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Сейчас: выключено");
    // подпись не ссылается на несуществующий элемент: экранный диктор читает переключатель по имени
    expect(toggle()?.getAttribute("aria-label")).toBe("Кэшировать инструкцию бота");
    expect(toggle()?.hasAttribute("aria-labelledby")).toBe(false);
  });

  it("по клику отправляет новое значение и показывает «включено»", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(okJson({ promptCacheEnabled: false }))
      .mockResolvedValueOnce(okJson({ promptCacheEnabled: true }));
    await mount(fetchMock);

    await act(async () => {
      toggle()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/settings/ai");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ promptCacheEnabled: true });
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Сейчас: включено");
  });

  it("если сохранить не удалось — остаётся прежнее значение и видно сообщение", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(okJson({ promptCacheEnabled: false }))
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    await mount(fetchMock);

    await act(async () => {
      toggle()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Не удалось сохранить");
  });

  it("пока настройки не загрузились, переключатель недоступен; при сбое загрузки — сообщение", async () => {
    await mount(jest.fn(async () => ({ ok: false, json: async () => ({}) })));

    expect(toggle()?.disabled).toBe(true);
    expect(container.textContent).toContain("Не удалось загрузить настройки ИИ");
  });

  it("в тексте нет названий поставщиков и инфраструктуры", async () => {
    await mount(jest.fn(async () => okJson({ promptCacheEnabled: false })));
    expect(container.textContent).not.toMatch(/gemini|google|mongo|render|evolution/i);
  });
});
