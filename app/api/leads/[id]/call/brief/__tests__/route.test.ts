import { baseBriefFor, ensureAiBrief } from "@/lib/call-brief-service";
import { getCallLogs, getLead } from "@/lib/db";

import { POST } from "../route";

jest.mock("@/lib/db", () => ({ getCallLogs: jest.fn(), getLead: jest.fn() }));
jest.mock("@/lib/call-brief-service", () => ({ baseBriefFor: jest.fn(), ensureAiBrief: jest.fn() }));

const ctx = { params: { id: "lead1" } };
const post = (body: unknown = {}) => POST(new Request("http://localhost", { method: "POST", body: JSON.stringify(body) }), ctx);
const PLAN = { purpose: "after_estimate", attempt: 1, createdAt: "2026-12-05T07:00:00.000Z" };

beforeEach(() => {
  jest.resetAllMocks();
  (getLead as jest.Mock).mockResolvedValue({ id: "lead1", callPlan: PLAN });
  (getCallLogs as jest.Mock).mockResolvedValue([]);
  (baseBriefFor as jest.Mock).mockReturnValue({ source: "base" });
  (ensureAiBrief as jest.Mock).mockResolvedValue({ source: "ai" });
});

describe("POST /call/brief", () => {
  it("возвращает тему от ИИ", async () => {
    const res = await post();
    expect(await res.json()).toEqual({ brief: { source: "ai" }, aiAvailable: true });
    expect(ensureAiBrief).toHaveBeenCalledWith("lead1", { force: undefined });
  });

  it("force передаётся дальше", async () => {
    await post({ force: true });
    expect(ensureAiBrief).toHaveBeenCalledWith("lead1", { force: true });
  });

  it("ИИ недоступен — базовая тема и честный признак, не ошибка", async () => {
    (ensureAiBrief as jest.Mock).mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ brief: { source: "base" }, aiAvailable: false });
  });

  it("без плана — 409 и без обращения к ИИ; нет лида — 404", async () => {
    (getLead as jest.Mock).mockResolvedValue({ id: "lead1" });
    expect((await post()).status).toBe(409);
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await post()).status).toBe(404);
    expect(ensureAiBrief).not.toHaveBeenCalled();
  });

  it("неверное тело — 400", async () => {
    expect((await post({ force: "yes" })).status).toBe(400);
  });
});
