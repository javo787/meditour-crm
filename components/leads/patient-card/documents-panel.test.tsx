/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { DocumentsPanel } from "@/components/leads/patient-card/documents-panel";
import { DOCUMENTS_CHANGED_EVENT } from "@/lib/ui-events";
import type { PatientDocument } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const originalFetch = global.fetch;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

// Вымышленные документы.
const doc = (over: Partial<PatientDocument> = {}): PatientDocument => ({
  id: Math.random().toString(36).slice(2),
  leadId: "lead1",
  filename: "f.jpg",
  mimeType: "image/jpeg",
  sizeBytes: 1000,
  source: "chat",
  at: "2026-12-01T10:00:00.000Z",
  status: "done",
  attempts: 1,
  category: "report",
  title: "Report",
  docDate: "01 Dec 2026",
  translationEn: "Synthetic translated text",
  reviewed: true,
  include: true,
  ...over,
});
const named = (name: string, n = 1) => doc({ title: `Report ${n}`, patientNameOnDoc: name });

const fetchMock = jest.fn();

async function mount(docs: PatientDocument[], opts: { leadName?: string; profileName?: string } = {}) {
  await act(async () => {
    root.render(
      <DocumentsPanel
        leadId="lead1"
        leadName={opts.leadName ?? "Контакт WhatsApp"}
        initialDocuments={docs}
        initialProfile={{ name: opts.profileName }}
      />
    );
  });
}

const nameInput = () => container.querySelector('input[placeholder="Rahimov Izatullo"]') as HTMLInputElement;
const profileSaves = () =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url).endsWith("/dossier/profile") && init?.method === "PUT")
    .map(([, init]) => JSON.parse(init.body as string));

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ documents: [] }) });
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe("DocumentsPanel: имя пациента в PDF", () => {
  it("если профиль пуст, а в чате «Контакт WhatsApp», подставляет имя, прочитанное на документах, и сохраняет его", async () => {
    await mount([named("Karimova Madina", 1), named("КАРИМОВА МАДИНА", 2)]);
    expect(nameInput().value).toBe("Karimova Madina");
    expect(profileSaves()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Karimova Madina" })]));
  });

  it("имя, сохранённое в профиле, документы не перебивают", async () => {
    await mount([named("Karimova Madina", 1), named("Karimova Madina", 2)], { profileName: "Typed Name" });
    expect(nameInput().value).toBe("Typed Name");
  });

  it("подхватывает имя, когда документы дочитались уже после открытия карточки", async () => {
    await mount([doc({ status: "processing" })]);
    expect(nameInput().value).toBe("");

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ documents: [named("Karimova Madina", 1), named("Karimova Madina", 2)] }),
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(DOCUMENTS_CHANGED_EVENT));
    });
    expect(nameInput().value).toBe("Karimova Madina");
  });

  it("если координатор сам правил поле, подсказка его не перезаписывает, даже когда он стёр имя", async () => {
    await mount([doc({ status: "processing" })], { leadName: "Контакт WhatsApp" });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput(), "Typed Name");
      nameInput().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(nameInput(), "");
      nameInput().dispatchEvent(new Event("input", { bubbles: true }));
    });

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ documents: [named("Karimova Madina", 1), named("Karimova Madina", 2)] }),
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(DOCUMENTS_CHANGED_EVENT));
    });
    expect(nameInput().value).toBe("");
  });

  it("файл называется так, как ответил сервер", async () => {
    await mount([named("Karimova Madina", 1), named("Karimova Madina", 2)]);
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes("/dossier?")
        ? {
            ok: true,
            headers: new Headers({ "Content-Disposition": 'attachment; filename="Dossier_Server_Name.pdf"' }),
            blob: async () => new Blob(["%PDF-"]),
          }
        : { ok: true, json: async () => ({ documents: [] }) }
    );
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:test";
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
    let downloaded = "";
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = this.download;
    });

    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Скачать PDF"));
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(downloaded).toBe("Dossier_Server_Name.pdf");
  });

  it("если сервер имени файла не прислал, имя берётся из поля", async () => {
    await mount([named("Karimova Madina", 1), named("Karimova Madina", 2)]);
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes("/dossier?")
        ? { ok: true, headers: new Headers(), blob: async () => new Blob(["%PDF-"]) }
        : { ok: true, json: async () => ({ documents: [] }) }
    );
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:test";
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => undefined;
    let downloaded = "";
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = this.download;
    });

    const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Скачать PDF"));
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(downloaded).toBe("Dossier_Karimova_Madina.pdf");
  });
});
