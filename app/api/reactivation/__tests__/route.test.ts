import {
  addToPromo,
  dismissForever,
  getBoard,
  preparePromo,
  restoreLead,
  startRewrite,
  sendReactivation,
  startGeneration,
} from "@/lib/reactivation-service";
import { GET, POST } from "../route";

jest.mock("@/lib/reactivation-service", () => ({
  getBoard: jest.fn(async () => ({ drafts: [] })),
  startGeneration: jest.fn(() => ({ running: true, created: 0, skipped: 0 })),
  startRewrite: jest.fn(async () => ({ ok: true })),
  sendReactivation: jest.fn(async () => ({ ok: false, status: 429, error: "Подождите 10 с" })),
  dismissForever: jest.fn(),
  restoreLead: jest.fn(),
  preparePromo: jest.fn(async () => ({ ok: true, created: 3 })),
  addToPromo: jest.fn(async () => ({ ok: false, status: 409, error: "Нельзя" })),
}));

const post = (body: unknown) =>
  POST(new Request("http://localhost/api/reactivation", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => jest.clearAllMocks());

describe("/api/reactivation", () => {
  it("returns the board and starts generation without waiting", async () => {
    expect(await (await GET()).json()).toEqual({ drafts: [] });
    expect(await (await post({ action: "generate" })).json()).toEqual({ running: true, created: 0, skipped: 0 });
    expect(getBoard).toHaveBeenCalled();
    expect(startGeneration).toHaveBeenCalled();
  });

  it("passes the refusal of a send to the screen", async () => {
    const res = await post({ action: "send", id: "r1", text: "Салом", aiContinues: true });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Подождите 10 с" });
    expect(sendReactivation).toHaveBeenCalledWith("r1", { text: "Салом", aiContinues: true });
  });

  it("rewrites a draft", async () => {
    expect((await post({ action: "rewrite", id: "r1" })).status).toBe(200);
    expect(startRewrite).toHaveBeenCalledWith("r1");
  });

  it("opts a lead out and back", async () => {
    await post({ action: "optout", leadId: "l1" });
    await post({ action: "restore", leadId: "l1" });
    expect(dismissForever).toHaveBeenCalledWith("l1");
    expect(restoreLead).toHaveBeenCalledWith("l1");
  });

  it("prepares the promo and adds a lead to it", async () => {
    expect(await (await post({ action: "promo" })).json()).toEqual({ ok: true, created: 3 });
    expect(preparePromo).toHaveBeenCalled();
    const res = await post({ action: "promoAdd", leadId: "l1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Нельзя" });
    expect(addToPromo).toHaveBeenCalledWith("l1");
  });

  it("rejects unknown actions and a send without text", async () => {
    expect((await post({ action: "blast" })).status).toBe(400);
    expect((await post({ action: "send", id: "r1", text: "", aiContinues: true })).status).toBe(400);
    expect(sendReactivation).not.toHaveBeenCalled();
  });
});
