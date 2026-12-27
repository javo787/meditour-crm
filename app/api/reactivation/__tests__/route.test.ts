import { dismissForever, generateBatch, getBoard, restoreLead, sendReactivation } from "@/lib/reactivation-service";
import { GET, POST } from "../route";

jest.mock("@/lib/reactivation-service", () => ({
  getBoard: jest.fn(async () => ({ drafts: [] })),
  generateBatch: jest.fn(async () => ({ created: 1, skipped: 0, done: true })),
  sendReactivation: jest.fn(async () => ({ ok: false, status: 429, error: "Подождите 10 с" })),
  dismissForever: jest.fn(),
  restoreLead: jest.fn(),
}));

const post = (body: unknown) =>
  POST(new Request("http://localhost/api/reactivation", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => jest.clearAllMocks());

describe("/api/reactivation", () => {
  it("returns the board and a generated batch", async () => {
    expect(await (await GET()).json()).toEqual({ drafts: [] });
    expect(await (await post({ action: "generate" })).json()).toEqual({ created: 1, skipped: 0, done: true });
    expect(getBoard).toHaveBeenCalled();
    expect(generateBatch).toHaveBeenCalled();
  });

  it("passes the refusal of a send to the screen", async () => {
    const res = await post({ action: "send", id: "r1", text: "Салом", aiContinues: true });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Подождите 10 с" });
    expect(sendReactivation).toHaveBeenCalledWith("r1", { text: "Салом", aiContinues: true });
  });

  it("opts a lead out and back", async () => {
    await post({ action: "optout", leadId: "l1" });
    await post({ action: "restore", leadId: "l1" });
    expect(dismissForever).toHaveBeenCalledWith("l1");
    expect(restoreLead).toHaveBeenCalledWith("l1");
  });

  it("rejects unknown actions and a send without text", async () => {
    expect((await post({ action: "blast" })).status).toBe(400);
    expect((await post({ action: "send", id: "r1", text: "", aiContinues: true })).status).toBe(400);
    expect(sendReactivation).not.toHaveBeenCalled();
  });
});
