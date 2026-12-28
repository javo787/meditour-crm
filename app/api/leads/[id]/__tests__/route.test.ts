import { addMessage, getLead, updateLead, updateTeamSettings } from "@/lib/db";
import { sendWhatsAppText } from "@/lib/evolution";

import { PATCH } from "../route";

jest.mock("@/lib/db", () => ({ addMessage: jest.fn(), getLead: jest.fn(), updateLead: jest.fn(), updateTeamSettings: jest.fn() }));
jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: jest.fn() }));

const ctx = { params: { id: "lead1" } };
const patch = (body: unknown) => PATCH(new Request("http://localhost", { method: "PATCH", body: JSON.stringify(body) }), ctx);
const lead = (over: Record<string, unknown> = {}) => ({ id: "lead1", name: "Тест", stage: "consult_done", assignee: "Не назначен", nextTouch: "2026-12-01T18:59:59.999Z", ...over });

beforeEach(() => {
  jest.resetAllMocks();
  (getLead as jest.Mock).mockResolvedValue(lead());
  (updateLead as jest.Mock).mockImplementation(async (_id: string, p: object) => ({ ...lead(), ...p }));
});

const update = () => (updateLead as jest.Mock).mock.calls[0][1];

describe("PATCH /api/leads/[id] — «Смета отправлена»", () => {
  it("ответ клиники отправлен: создаётся задача «позвонить» и касание на завтра, возвращая лид в работу", async () => {
    await patch({ stage: "estimate_sent" });
    const u = update();
    expect(u.stage).toBe("estimate_sent");
    expect(u.callPlan).toMatchObject({ purpose: "after_estimate", attempt: 1 });
    expect(Date.parse(u.callPlan.createdAt)).toBeLessThanOrEqual(Date.now());
    expect(u.estimateSentAt).toBe(u.callPlan.createdAt);
    expect(u.followUpStep).toBe(0);
    expect(u.noResponse).toBe(false);
    // касание — завтра по Душанбе (конец дня), а не «сейчас»
    const due = Date.parse(u.nextTouch);
    expect(due).toBeGreaterThan(Date.now());
    expect(due).toBeLessThanOrEqual(Date.now() + 2 * 86_400_000);
    // Пациенту само собой ничего не уходит: раньше здесь слалась русская фраза «Отправил(а) документы…».
    expect(sendWhatsAppText).not.toHaveBeenCalled();
    expect(addMessage).not.toHaveBeenCalled();
  });

  it("явная дата касания в том же запросе не перебивается", async () => {
    await patch({ stage: "estimate_sent", nextTouch: "2026-12-20T18:59:59.999Z", noResponse: true });
    const u = update();
    expect(u.nextTouch).toBe("2026-12-20T18:59:59.999Z");
    expect(u.noResponse).toBe(true);
    expect(u.callPlan).toBeDefined();
  });

  it("лид уже в «Смета отправлена» и меняется что-то другое — задача не пересоздаётся", async () => {
    (getLead as jest.Mock).mockResolvedValue(lead({ stage: "estimate_sent" }));
    await patch({ stage: "estimate_sent", notes: "заметка" });
    expect(update().callPlan).toBeUndefined();
    expect(update().nextTouch).toBeUndefined();
    expect(sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("другие этапы задачу звонка не создают", async () => {
    await patch({ stage: "awaiting_decision" });
    expect(update().callPlan).toBeUndefined();
    expect(update().nextTouch).toBeUndefined();
  });

  it("нет лида — 404, неверные данные — 400", async () => {
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await patch({ stage: "estimate_sent" })).status).toBe(404);
    expect((await patch({ stage: "nonsense" })).status).toBe(400);
    expect(addMessage).not.toHaveBeenCalled();
    expect(updateTeamSettings).not.toHaveBeenCalled();
  });
});
