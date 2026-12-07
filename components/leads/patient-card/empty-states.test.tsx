/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { AnamnesisPanel } from "@/components/leads/patient-card/anamnesis-panel";
import { CallPanel } from "@/components/leads/patient-card/call-panel";
import { CaseAssistantPanel } from "@/components/leads/patient-card/case-assistant-panel";
import { ChatPanel } from "@/components/leads/patient-card/chat-panel";
import { CompletenessPanel } from "@/components/leads/patient-card/completeness-panel";
import { DocumentsPanel } from "@/components/leads/patient-card/documents-panel";
import { NotesPanel } from "@/components/leads/patient-card/notes-panel";
import type { Lead } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

// Пустые состояния и подсказки полей короткие: без вводных слов и инструкций «нажмите…».
// Тест держит это правило, чтобы длинные пояснения не возвращались.
const INSTRUCTION = /нажмите|добавьте|вставьте|например|чтобы собрать|запускается сама/i;

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;
beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
});
afterAll(() => {
  delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  (globalThis as { fetch?: unknown }).fetch = jest.fn();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// Вымышленный лид без анамнеза.
const lead = {
  id: "lead1",
  name: "Тест Пациентов",
  phone: "+992000000000",
  stage: "new",
  nextTouch: "2026-12-08T18:59:59.999Z",
} as Lead;

async function render(el: React.ReactElement) {
  await act(async () => {
    root.render(el);
  });
  return {
    text: container.textContent ?? "",
    placeholders: Array.from(container.querySelectorAll("[placeholder]")).map((e) => e.getAttribute("placeholder") ?? ""),
  };
}

describe("пустые состояния", () => {
  it("анамнез: только «Ещё не собран»", async () => {
    const { text } = await render(<AnamnesisPanel lead={lead} />);
    expect(text).toContain("Ещё не собран");
    expect(text).not.toMatch(INSTRUCTION);
    expect(text).not.toContain("из чата с пациентом");
  });

  it("документы: «Пока пусто» без подзаголовка и инструкций", async () => {
    const { text } = await render(
      <DocumentsPanel leadId="lead1" leadName="Тест Пациентов" initialDocuments={[]} initialProfile={{}} />
    );
    expect(text).toContain("Пока пусто");
    expect(text).not.toMatch(INSTRUCTION);
    expect(text).not.toContain("Medical Request");
  });

  it("проверка полноты без отчёта: «Ещё не проверено»", async () => {
    const { text } = await render(<CompletenessPanel leadId="lead1" initialReport={null} />);
    expect(text).toContain("Ещё не проверено");
    expect(text).not.toMatch(INSTRUCTION);
  });

  it("запрос врачам без сообщений: «Запроса пока нет», короткая подсказка поля", async () => {
    const { text, placeholders } = await render(<CaseAssistantPanel leadId="lead1" initialMessages={[]} />);
    expect(text).toContain("Запроса пока нет");
    expect(text).not.toMatch(INSTRUCTION);
    expect(placeholders).toEqual(["Документы или уточнение…"]);
  });

  it("переписка: одно слово в подсказке поля, независимо от режима ИИ", async () => {
    for (const aiPaused of [false, true]) {
      const { placeholders } = await render(<ChatPanel leadId="lead1" initialMessages={[]} initialAiPaused={aiPaused} />);
      expect(placeholders).toEqual(["Сообщение…"]);
    }
  });

  it("заметки: подсказка без примера", async () => {
    const { placeholders } = await render(<NotesPanel leadId="lead1" initialNotes="" />);
    expect(placeholders).toEqual(["Заметка…"]);
  });

  it("звонок не запланирован: одна фраза и две кнопки", async () => {
    const { text } = await render(
      <CallPanel
        leadId="lead1"
        stage="estimate_sent"
        initialPlan={null}
        initialNextTouch={lead.nextTouch}
        initialBrief={null}
        initialLogs={[]}
      />
    );
    expect(text).toContain("Звонок не запланирован");
    expect(text).toContain("Позвонить сегодня");
    expect(text).not.toMatch(INSTRUCTION);
  });

  it("форма итога звонка: у полей нет подсказок с примерами", async () => {
    const { placeholders } = await render(
      <CallPanel
        leadId="lead1"
        stage="estimate_sent"
        initialPlan={{ purpose: "after_estimate", attempt: 1, createdAt: "2026-12-05T08:00:00.000Z" }}
        initialNextTouch="2026-12-01T18:59:59.999Z"
        initialBrief={null}
        initialLogs={[]}
      />
    );
    expect(placeholders.filter((p) => INSTRUCTION.test(p))).toEqual([]);
  });
});
