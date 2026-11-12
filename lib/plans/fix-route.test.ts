const mockGetPlan = jest.fn();
const mockSavePlan = jest.fn();
const mockEvaluate = jest.fn();
const mockFix = jest.fn();
jest.mock("@/lib/plans/db", () => ({
  getPlan: (...a: unknown[]) => mockGetPlan(...a),
  savePlan: (...a: unknown[]) => mockSavePlan(...a),
  effectiveGeneration: (g: unknown) => g,
}));
jest.mock("@/lib/plans/evaluate", () => ({ evaluatePlan: (...a: unknown[]) => mockEvaluate(...a) }));
jest.mock("@/lib/plans/fix", () => ({ fixPlanContent: (...a: unknown[]) => mockFix(...a) }));
jest.mock("@/lib/logger", () => {
  const logger: Record<string, jest.Mock> = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  logger.child = jest.fn(() => logger);
  return { createLogger: () => logger, newRequestId: () => "req" };
});

import { POST } from "@/app/api/plans/[id]/fix/route";
import { newPlanOptions } from "@/lib/plans/defaults";
import type { PlanWarning } from "@/lib/plans/schema";
import { fictionalContent } from "@/lib/plans/test-fixtures";

const doctorWarning: PlanWarning = {
  code: "clinic-doctor-mismatch",
  level: "warn",
  message: "У клиники «Manipal» в плане врач «Dr. Khushbu Goel», а в письме — «Dr. Rajni Farmania»",
  path: "clinics[1].doctor",
};
const verifiedWarning: PlanWarning = {
  code: "clinics-unverified",
  level: "warn",
  message: "Врачи и клиники не проверены по сайтам клиник",
};

const planWith = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  leadId: null,
  version: 4,
  status: "draft",
  source: { text: "Dear Sir/Madam. The letter text is long enough to be a real letter for the plan.", kind: "paste", sha256: "x" },
  content: fictionalContent(),
  options: newPlanOptions(),
  warnings: [doctorWarning, verifiedWarning],
  generation: { state: "done" },
  ...over,
});

const call = (body: unknown) =>
  POST(new Request("https://example.com/api/plans/p1/fix", { method: "POST", body: JSON.stringify(body) }), { params: { id: "p1" } });
const ask = (warnings: PlanWarning[] = [doctorWarning], version = 4) => call({ version, warnings });

const fixed = () => {
  const content = fictionalContent();
  content.clinics[1].doctor = "Dr. Rajni Farmania";
  return {
    content,
    changes: [{ path: "clinics[1].doctor", label: "Клиника «Manipal» · врач", before: "Dr. Khushbu Goel", after: "Dr. Rajni Farmania", reason: "Врач взят из письма" }],
    unresolved: [],
  };
};

describe("POST /api/plans/[id]/fix", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetPlan.mockResolvedValue(planWith());
    mockFix.mockResolvedValue(fixed());
    mockEvaluate.mockResolvedValue([verifiedWarning]); // предупреждение про врача исчезло
    mockSavePlan.mockImplementation(async (_id: string, patch: { warnings: PlanWarning[]; content: unknown }) => ({
      ok: true,
      plan: planWith({ version: 5, content: patch.content, warnings: patch.warnings }),
    }));
  });

  it("rejects a malformed body", async () => {
    expect((await call({ version: 0, warnings: [] })).status).toBe(400);
    expect((await call("nope")).status).toBe(400);
  });

  it.each([
    ["no such plan", () => mockGetPlan.mockResolvedValue(undefined), 404, undefined],
    ["a generation is running", () => mockGetPlan.mockResolvedValue(planWith({ generation: { state: "running" } })), 409, "generating"],
    ["the plan has no content yet", () => mockGetPlan.mockResolvedValue(planWith({ content: undefined })), 409, "empty"],
    ["the screen shows an older version", () => mockGetPlan.mockResolvedValue(planWith({ version: 7 })), 409, "conflict"],
  ])("refuses when %s", async (_label, arrange, status, code) => {
    arrange();
    const res = await ask();
    expect(res.status).toBe(status);
    if (code) expect((await res.json()).code).toBe(code);
    expect(mockFix).not.toHaveBeenCalled();
  });

  it("fixes only warnings that exist in the saved plan and that AI can fix, ignoring what the client invented", async () => {
    const invented: PlanWarning = { code: "letter-issue", level: "warn", message: "придуманное клиентом" };
    const res = await ask([doctorWarning, verifiedWarning, invented]);
    expect(res.status).toBe(200);
    expect(mockFix.mock.calls[0][0].warnings).toEqual([doctorWarning]);
  });

  it("answers 400 when nothing selected can be fixed by AI", async () => {
    const res = await ask([verifiedWarning]);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("nothing-to-fix");
    expect(mockFix).not.toHaveBeenCalled();
  });

  it("applies the fix: re-checks, saves with the version the person saw, reports the changes", async () => {
    const res = await ask();
    expect(res.status).toBe(200);

    expect(mockEvaluate).toHaveBeenCalledWith(expect.objectContaining({ content: fixed().content }));
    expect(mockSavePlan).toHaveBeenCalledWith("p1", { version: 4, content: fixed().content, warnings: [verifiedWarning] });

    const body = await res.json();
    expect(body.plan.version).toBe(5);
    expect(body.changes).toHaveLength(1);
    expect(body.changes[0].after).toBe("Dr. Rajni Farmania");
    expect(body).toMatchObject({ resolved: 1, remaining: 0, unresolved: [] });
  });

  it("counts a warning as remaining when it is still there after the fix", async () => {
    mockEvaluate.mockResolvedValue([doctorWarning, verifiedWarning]);
    const body = await (await ask()).json();
    expect(body).toMatchObject({ resolved: 0, remaining: 1 });
  });

  it("does not touch the plan when the model could only list what needs a human decision", async () => {
    mockFix.mockResolvedValue({
      content: fictionalContent(),
      changes: [],
      unresolved: [{ message: "BLK: Дели или Гуруграм", reason: "Письмо называет два города" }],
    });
    const res = await ask();
    expect(res.status).toBe(200);
    expect(mockSavePlan).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.changes).toEqual([]);
    expect(body.unresolved[0].reason).toContain("два города");
    expect(body.plan.version).toBe(4);
  });

  it("refuses a fix that would introduce a new error", async () => {
    mockEvaluate.mockResolvedValue([
      verifiedWarning,
      { code: "money-invented", level: "error", message: "Сумма 9 999 не найдена в письме", path: "costs.groups[0].rows[0].amount" },
    ]);
    const res = await ask();
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("worse");
    expect(body.error).toContain("Сумма 9 999");
    expect(mockSavePlan).not.toHaveBeenCalled();
  });

  it("tolerates errors that were already in the plan", async () => {
    const old: PlanWarning = { code: "money-missing", level: "error", message: "Сумма 5 500 из письма не попала в план" };
    mockGetPlan.mockResolvedValue(planWith({ warnings: [doctorWarning, old] }));
    mockEvaluate.mockResolvedValue([old]);
    expect((await ask()).status).toBe(200);
    expect(mockSavePlan).toHaveBeenCalled();
  });

  it("answers 502 when the model fails, without saving anything", async () => {
    mockFix.mockRejectedValue(new Error("Gemini 503"));
    const res = await ask();
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("fix-failed");
    expect(mockSavePlan).not.toHaveBeenCalled();
  });

  it.each(["conflict", "generating"])("answers 409 when the save finds the plan %s", async (reason) => {
    mockSavePlan.mockResolvedValue({ ok: false, reason });
    const res = await ask();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(reason);
  });
});
