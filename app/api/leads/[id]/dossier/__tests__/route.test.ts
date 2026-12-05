import { getDocuments, getDossierProfile, getLead } from "@/lib/db";

import { GET } from "../route";

jest.mock("@/lib/db", () => ({ getDocuments: jest.fn(), getDossierProfile: jest.fn(), getLead: jest.fn() }));
jest.mock("@/lib/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger };
  return { createLogger: () => logger, newRequestId: () => "req" };
});
const mockBuild = jest.fn();
jest.mock("@/lib/dossier-pdf", () => ({ buildDossierPdf: (...args: unknown[]) => mockBuild(...args) }));

const ctx = { params: { id: "lead1" } };
const get = (qs = "") => GET(new Request(`http://localhost/api/leads/lead1/dossier${qs}`), ctx);

// Вымышленные данные.
const doc = (over: Record<string, unknown> = {}) => ({
  id: Math.random().toString(36).slice(2), leadId: "lead1", filename: "f.jpg", mimeType: "image/jpeg", sizeBytes: 1,
  source: "chat", at: "2026-12-01T10:00:00.000Z", status: "done", attempts: 1, category: "report", title: "Report",
  docDate: "01 Dec 2026", translationEn: "Synthetic translated text", reviewed: true, include: true, ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  mockBuild.mockResolvedValue(Buffer.from("%PDF-test"));
  (getLead as jest.Mock).mockResolvedValue({ id: "lead1", name: "Контакт WhatsApp" });
  (getDossierProfile as jest.Mock).mockResolvedValue({});
  (getDocuments as jest.Mock).mockResolvedValue([
    doc({ patientNameOnDoc: "Karimova Madina" }),
    doc({ patientNameOnDoc: "КАРИМОВА МАДИНА", title: "Other", docDate: "02 Dec 2026", translationEn: "Another text" }),
  ]);
});

const builtName = () => mockBuild.mock.calls[0][0].name as string;

describe("GET /api/leads/[id]/dossier — имя пациента", () => {
  it("если имени нет ни на экране, ни в профиле, а в чате «Контакт WhatsApp» — берёт имя с документов: в файле и в PDF", async () => {
    const res = await get();

    expect(res.status).toBe(200);
    expect(builtName()).toMatch(/^Karimova Madina$|^Karimova Madina$/);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="Dossier_Karimova_Madina.pdf"');
  });

  it("введённое координатором имя главнее документов и профиля", async () => {
    (getDossierProfile as jest.Mock).mockResolvedValue({ name: "Profile Name" });
    const res = await get("?name=Typed%20Name");
    expect(builtName()).toBe("Typed Name");
    expect(res.headers.get("Content-Disposition")).toContain("Dossier_Typed_Name.pdf");
  });

  it("профиль главнее документов", async () => {
    (getDossierProfile as jest.Mock).mockResolvedValue({ name: "Profile Name" });
    await get();
    expect(builtName()).toBe("Profile Name");
  });

  it("если на документах имени нет, берётся имя из чата", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doc(), doc({ title: "Other", docDate: "02 Dec 2026", translationEn: "x y" })]);
    (getLead as jest.Mock).mockResolvedValue({ id: "lead1", name: "Бобоева Мадина" });
    const res = await get();
    expect(builtName()).toBe("Boboeva Madina");
    expect(res.headers.get("Content-Disposition")).toContain("Dossier_Boboeva_Madina.pdf");
  });

  it("если имя взять неоткуда, файл называется Dossier_patient.pdf, как раньше", async () => {
    (getDocuments as jest.Mock).mockResolvedValue([doc()]);
    const res = await get();
    expect(builtName()).toBe("");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="Dossier_patient.pdf"');
  });
});
