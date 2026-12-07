/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { COMPLETENESS_EVENT, CompletenessPanel } from "@/components/leads/patient-card/completeness-panel";
import type { CompletenessReport } from "@/lib/completeness";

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

const REPORT: CompletenessReport = {
  items: [
    { id: "age_sex", label: "Возраст и пол", status: "have", required: true, note: "написал пациент", kind: "base" },
    { id: "diagnosis", label: "Точный диагноз", status: "unclear", required: true, note: "только на фото", kind: "base" },
    { id: "recent_tests", label: "Свежие обследования и анализы", status: "missing", required: true, note: "нет", kind: "base" },
    { id: "logistics", label: "Откуда приедет, кто сопровождает, желаемые сроки", status: "missing", required: false, kind: "base" },
    { id: "specific-1", label: "Острота зрения обоих глаз", status: "missing", required: true, kind: "specific" },
  ],
  score: 42,
  readyToSend: false,
  missingRequired: ["Свежие обследования и анализы", "Острота зрения обоих глаз"],
  patientQuestions: { language: "tg", messages: ["Анализҳои охирин доред?", "Чашми дигар чӣ ҳол дорад?"] },
  generatedAt: "2026-12-05T10:00:00.000Z",
  trigger: "handoff",
  basis: { messages: 12, documentsRead: 2, documentsPending: 0, photosUnread: 3 },
};

async function mount(props: Partial<React.ComponentProps<typeof CompletenessPanel>> = {}) {
  await act(async () => {
    root.render(<CompletenessPanel leadId="lead1" initialReport={null} {...props} />);
  });
}

// Панель берёт initialReport только при первом показе, поэтому для другого отчёта монтируем её заново.
async function remount(props: Partial<React.ComponentProps<typeof CompletenessPanel>>) {
  act(() => root.unmount());
  root = createRoot(container);
  await mount(props);
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes(label));
const click = (el?: Element) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

describe("CompletenessPanel", () => {
  it("без отчёта коротко пишет «Ещё не проверено» и даёт кнопку «Проверить»", async () => {
    await mount();
    expect(text()).toContain("Ещё не проверено");
    expect(text()).not.toContain("Запускается сама");
    expect(button("Проверить")).toBeDefined();
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });

  it("показывает процент, итог, список пунктов с метками и пояснениями", async () => {
    await mount({ initialReport: REPORT });
    const bar = container.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("42");
    expect(text()).toContain("42%");
    expect(text()).toContain("Не хватает обязательного: 2");
    expect(text()).toContain("Точный диагноз");
    expect(text()).toContain("только на фото");
    expect(text()).toContain("под этот диагноз");
    expect(text()).toContain("необязательно");
    expect(text()).toContain("по переписке (12) и документам (2)");
    expect(button("Проверить заново")).toBeDefined();
  });

  it("если часть фото из чата не прочитана — говорит сколько, без длинных инструкций, и не пугает, когда всё прочитано", async () => {
    await mount({ initialReport: REPORT });
    expect(text()).toContain("Фото из чата не прочитаны: 3");
    expect(text()).not.toContain("«Фото из переписки»");

    await remount({ initialReport: { ...REPORT, basis: { ...REPORT.basis, photosUnread: 0 } } });
    expect(text()).not.toContain("не прочитаны");

    // отчёты, сохранённые до этой версии, поля не содержат
    const { photosUnread: _omit, ...legacyBasis } = REPORT.basis;
    await remount({ initialReport: { ...REPORT, basis: legacyBasis } });
    expect(text()).not.toContain("не прочитаны");
  });

  it("статус каждого пункта доступен и без цвета: есть / неясно / нет", async () => {
    await mount({ initialReport: REPORT });
    const rows = Array.from(container.querySelectorAll("li")).filter((li) => li.textContent?.includes("Точный диагноз"));
    expect(rows[0].textContent).toContain("Неясно");
    const missing = Array.from(container.querySelectorAll("li")).find((li) => li.textContent?.includes("Свежие обследования"));
    expect(missing?.textContent).toContain("Нет");
  });

  it("итог для готового дела и для «можно, но неясное»", async () => {
    const ready: CompletenessReport = { ...REPORT, items: REPORT.items.map((i) => ({ ...i, status: "have" as const })), readyToSend: true, missingRequired: [], score: 100, patientQuestions: { language: "ru", messages: [] } };
    await mount({ initialReport: ready });
    expect(text()).toContain("Готово к отправке врачам");
    expect(text()).not.toContain("Что спросить у пациента");

    const check: CompletenessReport = { ...ready, items: ready.items.map((i) => (i.id === "diagnosis" ? { ...i, status: "unclear" as const } : i)), score: 90 };
    await remount({ initialReport: check });
    expect(text()).toContain("Можно отправлять, но есть неясное");
  });

  it("вопросы пациенту: язык, копирование одного и всех сообщений", async () => {
    const writeText = jest.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mount({ initialReport: REPORT });

    expect(text()).toContain("Что спросить у пациента");
    expect(text()).toContain("таджикский");
    expect(text()).toContain("Анализҳои охирин доред?");

    await click(container.querySelectorAll('button[aria-label="Копировать сообщение"]')[1]);
    expect(writeText).toHaveBeenLastCalledWith("Чашми дигар чӣ ҳол дорад?");

    await click(button("Копировать все"));
    expect(writeText).toHaveBeenLastCalledWith("Анализҳои охирин доред?\n\nЧашми дигар чӣ ҳол дорад?");
    expect(text()).toContain("Скопировано");
  });

  it("предупреждает о документах в обработке и об устаревшем результате", async () => {
    await mount({
      initialReport: { ...REPORT, basis: { ...REPORT.basis, documentsPending: 2 } },
      lastMessageAt: "2026-12-05T11:00:00.000Z",
    });
    expect(text()).toContain("Документов в обработке: 2");
    expect(text()).toContain("Пациент написал после проверки");

    await remount({ initialReport: REPORT, lastMessageAt: "2026-12-05T09:00:00.000Z" });
    expect(text()).not.toContain("Пациент написал после проверки");
    expect(text()).not.toContain("Документов в обработке");
  });

  it("кнопка запускает проверку, показывает новый отчёт и сообщает соседним панелям", async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ report: REPORT }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const heard = jest.fn();
    const listener = (e: Event) => heard((e as CustomEvent).detail);
    window.addEventListener(COMPLETENESS_EVENT, listener);

    await mount();
    await click(button("Проверить"));
    window.removeEventListener(COMPLETENESS_EVENT, listener);

    expect(fetchMock).toHaveBeenCalledWith("/api/leads/lead1/completeness", { method: "POST" });
    expect(text()).toContain("42%");
    expect(heard).toHaveBeenCalledWith(REPORT);
  });

  it("ошибка сервера показывается текстом из ответа, прежний отчёт остаётся", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, json: async () => ({ error: "Переписки и документов пока нет — нечего проверять" }) })) as unknown as typeof fetch;
    await mount({ initialReport: REPORT });
    await click(button("Проверить заново"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("нечего проверять");
    expect(text()).toContain("42%");
  });

  it("при обрыве связи — понятное сообщение", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await mount();
    await click(button("Проверить"));
    expect(text()).toContain("проверьте соединение");
  });

  it("в тексте нет названий поставщиков и инфраструктуры", async () => {
    await mount({ initialReport: REPORT });
    expect(text()).not.toMatch(/gemini|google|mongo|render|evolution|webhook/i);
  });
});
