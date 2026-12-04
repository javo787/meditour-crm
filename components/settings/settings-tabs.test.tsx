/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { SettingsTabs } from "@/components/settings/settings-tabs";

// Панели ходят в сеть — здесь проверяется только сама полоса вкладок.
jest.mock("@/components/settings/team-panel", () => ({ TeamPanel: () => <p>панель-команда</p> }));
jest.mock("@/components/settings/platform-status-panel", () => ({ PlatformStatusPanel: () => <p>панель-система</p> }));
jest.mock("@/components/settings/telegram-panel", () => ({ TelegramPanel: () => <p>панель-телеграм</p> }));
jest.mock("@/components/settings/storage-panel", () => ({ StoragePanel: () => <p>панель-хранилище</p> }));
jest.mock("@/components/settings/logs-panel", () => ({ LogsPanel: () => <p>панель-журналы</p> }));
jest.mock("@/components/settings/ai-settings-panel", () => ({ AiSettingsPanel: () => <p>панель-настройки-ии</p> }));
jest.mock("@/components/settings/ai-test-panel", () => ({ AiTestPanel: () => <p>панель-ии</p> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(<SettingsTabs />);
  });
}

const tabs = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
const selectedLabel = () => tabs().find((t) => t.getAttribute("aria-selected") === "true")?.textContent;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.history.replaceState(null, "", "/dashboard/settings");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

describe("SettingsTabs", () => {
  it("вкладка «Журналы» стоит между «Хранилищем» и «Тестом ИИ»", async () => {
    await mount();
    expect(tabs().map((t) => t.textContent)).toEqual(["Команда", "Система", "Хранилище", "Журналы", "Тест ИИ"]);
    expect(selectedLabel()).toBe("Команда");
  });

  it("по клику показывает панель журналов и записывает вкладку в адрес", async () => {
    await mount();
    const logsTab = tabs().find((t) => t.textContent === "Журналы");
    await act(async () => {
      logsTab?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("панель-журналы");
    expect(window.location.hash).toBe("#logs");
    expect(selectedLabel()).toBe("Журналы");
  });

  it("ссылка с #logs открывает журналы и прокручивает вкладку в видимую область", async () => {
    const scrollIntoView = jest.fn();
    (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollIntoView;
    window.history.replaceState(null, "", "/dashboard/settings#logs");

    await mount();

    expect(selectedLabel()).toBe("Журналы");
    expect(container.textContent).toContain("панель-журналы");
    const lastCall = scrollIntoView.mock.contexts[scrollIntoView.mock.calls.length - 1] as HTMLElement;
    expect(lastCall.textContent).toBe("Журналы");
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("без scrollIntoView (старый браузер, jsdom) вкладки работают как обычно", async () => {
    expect((Element.prototype as { scrollIntoView?: unknown }).scrollIntoView).toBeUndefined();
    window.history.replaceState(null, "", "/dashboard/settings#storage");
    await mount();
    expect(selectedLabel()).toBe("Хранилище");
    expect(container.textContent).toContain("панель-хранилище");
  });
});
