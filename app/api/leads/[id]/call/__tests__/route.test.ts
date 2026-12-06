import { addCallLog, getCallLogs, getLead, setCallPlan, updateLead } from "@/lib/db";
import { getBriefForDisplay } from "@/lib/call-brief-service";

import { GET, POST, PUT } from "../route";

jest.mock("@/lib/db", () => ({
  addCallLog: jest.fn(),
  getCallLogs: jest.fn(),
  getLead: jest.fn(),
  setCallPlan: jest.fn(),
  updateLead: jest.fn(),
}));
jest.mock("@/lib/call-brief-service", () => ({ getBriefForDisplay: jest.fn() }));
jest.mock("@/lib/logger", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => logger };
  return { createLogger: () => logger, newRequestId: () => "req" };
});

const ctx = { params: { id: "lead1" } };
const json = (method: string, body: unknown) =>
  new Request("http://localhost/api/leads/lead1/call", { method, body: JSON.stringify(body) });

const PLAN = { purpose: "after_estimate" as const, attempt: 1, createdAt: "2026-12-05T07:00:00.000Z" };
const lead = (over: Record<string, unknown> = {}) => ({
  id: "lead1", name: "Тестовый Пациент", stage: "estimate_sent", nextTouch: "2026-12-06T18:59:59.999Z", callPlan: PLAN, ...over,
});
const dayAfter = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

beforeEach(() => {
  jest.resetAllMocks();
  (getLead as jest.Mock).mockResolvedValue(lead());
  (addCallLog as jest.Mock).mockImplementation(async (_id: string, entry: object) => ({ id: "log1", leadId: "lead1", ...entry }));
  (updateLead as jest.Mock).mockResolvedValue(undefined);
  (setCallPlan as jest.Mock).mockImplementation(async (_id: string, plan: unknown) => lead({ callPlan: plan ?? undefined, stage: "awaiting_decision" }));
  (getCallLogs as jest.Mock).mockResolvedValue([]);
  (getBriefForDisplay as jest.Mock).mockResolvedValue({ source: "base", goal: "g" });
});

describe("GET /call", () => {
  it("отдаёт план, срок, тему и журнал", async () => {
    const res = await GET(new Request("http://localhost"), ctx);
    expect(await res.json()).toEqual({ plan: PLAN, nextTouch: "2026-12-06T18:59:59.999Z", brief: { source: "base", goal: "g" }, logs: [] });
  });

  it("нет лида — 404", async () => {
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await GET(new Request("http://localhost"), ctx)).status).toBe(404);
  });
});

describe("POST /call — итог звонка", () => {
  it("«Думает»: пишет журнал, назначает касание, двигает этап, ставит новый план", async () => {
    const res = await POST(json("POST", { outcome: "thinking", summary: "Обсудит с семьёй", objections: ["family"], planCreatedAt: PLAN.createdAt }), ctx);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(addCallLog).toHaveBeenCalledWith("lead1", expect.objectContaining({ outcome: "thinking", summary: "Обсудит с семьёй", objections: ["family"], attempt: 1 }));
    expect(updateLead).toHaveBeenCalledWith("lead1", expect.objectContaining({ stage: "awaiting_decision", noResponse: false, nextTouch: expect.any(String) }));
    expect(setCallPlan).toHaveBeenCalledWith("lead1", expect.objectContaining({ purpose: "followup", attempt: 1 }));
    expect(body.entry.id).toBe("log1");
    expect(body.next.note).toBe("Узнать решение пациента");
    expect(body.stage).toBe("awaiting_decision");
  });

  it("явная дата следующего звонка используется", async () => {
    const chosen = dayAfter(10);
    await POST(json("POST", { outcome: "needs_info", nextTouch: chosen }), ctx);
    expect(updateLead).toHaveBeenCalledWith("lead1", expect.objectContaining({ nextTouch: chosen }));
  });

  it("дату в прошлом отклоняет, ничего не записывая", async () => {
    const res = await POST(json("POST", { outcome: "thinking", nextTouch: dayAfter(-3) }), ctx);
    expect(res.status).toBe(400);
    expect(addCallLog).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
  });

  it("повторная отправка того же итога (план уже другой) — 409 и ничего не пишется", async () => {
    const res = await POST(json("POST", { outcome: "thinking", planCreatedAt: "2026-12-01T00:00:00.000Z" }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("stale-plan");
    expect(addCallLog).not.toHaveBeenCalled();
  });

  it("отказ: этап «Отказ» с причиной, план снимается, дату не требует", async () => {
    await POST(json("POST", { outcome: "declined", declinedReason: "Выбрал другую клинику", nextTouch: dayAfter(-30) }), ctx);
    expect(updateLead).toHaveBeenCalledWith("lead1", { stage: "declined", declinedReason: "Выбрал другую клинику" });
    expect(setCallPlan).toHaveBeenCalledWith("lead1", null);
  });

  it("недозвон: попытка 2, звонок завтра, этап не меняется", async () => {
    await POST(json("POST", { outcome: "no_answer" }), ctx);
    expect(setCallPlan).toHaveBeenCalledWith("lead1", expect.objectContaining({ purpose: "retry", attempt: 2 }));
    expect((updateLead as jest.Mock).mock.calls[0][1].stage).toBeUndefined();
  });

  it("мусорные данные и неизвестный исход — 400; нет лида — 404", async () => {
    expect((await POST(json("POST", { outcome: "maybe" }), ctx)).status).toBe(400);
    expect((await POST(json("POST", { summary: "без исхода" }), ctx)).status).toBe(400);
    expect((await POST(new Request("http://localhost", { method: "POST", body: "не json" }), ctx)).status).toBe(400);
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await POST(json("POST", { outcome: "ready" }), ctx)).status).toBe(404);
  });
});

describe("PUT /call — запланировать вручную", () => {
  it("для лида в «Смета отправлена» без плана создаёт задачу на выбранную дату", async () => {
    (getLead as jest.Mock).mockResolvedValue(lead({ callPlan: undefined }));
    const chosen = dayAfter(2);
    const res = await PUT(json("PUT", { nextTouch: chosen }), ctx);
    expect(res.status).toBe(200);
    expect(updateLead).toHaveBeenCalledWith("lead1", { nextTouch: chosen, noResponse: false });
    expect(setCallPlan).toHaveBeenCalledWith("lead1", expect.objectContaining({ purpose: "after_estimate", attempt: 1 }));
  });

  it("без даты — сегодня", async () => {
    (getLead as jest.Mock).mockResolvedValue(lead({ callPlan: undefined }));
    await PUT(json("PUT", {}), ctx);
    const patch = (updateLead as jest.Mock).mock.calls[0][1];
    expect(Date.parse(patch.nextTouch)).toBeGreaterThanOrEqual(Date.now());
    expect(Date.parse(patch.nextTouch)).toBeLessThan(Date.now() + 86_400_000);
  });

  it("если план уже есть или лид на раннем этапе — 409", async () => {
    expect((await PUT(json("PUT", {}), ctx)).status).toBe(409);
    (getLead as jest.Mock).mockResolvedValue(lead({ callPlan: undefined, stage: "new" }));
    expect((await PUT(json("PUT", {}), ctx)).status).toBe(409);
    expect(setCallPlan).not.toHaveBeenCalled();
  });

  it("дата в прошлом — 400", async () => {
    (getLead as jest.Mock).mockResolvedValue(lead({ callPlan: undefined }));
    expect((await PUT(json("PUT", { nextTouch: dayAfter(-5) }), ctx)).status).toBe(400);
  });
});
