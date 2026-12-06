import { runCallReminders, MAX_BRIEFS_PER_RUN } from "./call-reminders";
import { ensureAiBrief } from "@/lib/call-brief-service";
import { getLeadsWithDueCalls, markCallReminded } from "@/lib/db";
import { notifyCoordinator } from "@/lib/telegram-alerts";
import type { CallBrief } from "@/lib/call-brief";
import type { Lead } from "@/lib/types";

jest.mock("@/lib/db", () => ({ getLeadsWithDueCalls: jest.fn(), markCallReminded: jest.fn() }));
jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: jest.fn() }));
jest.mock("@/lib/call-brief-service", () => ({ ensureAiBrief: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn().mockReturnThis() }),
  newRequestId: () => "req",
}));

const NOW = new Date("2026-12-06T08:00:00.000Z");
const touch = "2026-12-06T18:59:59.999Z";
const lead = (id: string, over: Partial<Lead> = {}): Lead =>
  ({ id, name: `Лид ${id}`, phone: "992900000000", stage: "estimate_sent", nextTouch: touch, callPlan: { purpose: "after_estimate", attempt: 1, createdAt: "2026-12-05T07:00:00.000Z" }, ...over }) as Lead;
const fresh = (): CallBrief => ({ goal: "g", opening: "", topics: [], questions: [], cautions: [], source: "ai", generatedAt: NOW.toISOString() });
const old = (): CallBrief => ({ ...fresh(), generatedAt: "2026-12-05T10:00:00.000Z" });

beforeEach(() => {
  jest.resetAllMocks();
  (notifyCoordinator as jest.Mock).mockResolvedValue({ status: "sent" });
  (ensureAiBrief as jest.Mock).mockResolvedValue(fresh());
});

describe("runCallReminders", () => {
  it("ищет задачи со сроком до конца сегодняшнего дня по Душанбе", async () => {
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([]);
    await runCallReminders(NOW);
    expect((getLeadsWithDueCalls as jest.Mock).mock.calls[0][0].toISOString()).toBe("2026-12-06T18:59:59.999Z");
  });

  it("напоминает в Telegram и помечает, для какой даты напомнили", async () => {
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([lead("a")]);
    const result = await runCallReminders(NOW);
    expect(notifyCoordinator).toHaveBeenCalledWith("call_due", { id: "a", name: "Лид a", phone: "992900000000" });
    expect(markCallReminded).toHaveBeenCalledWith("a", touch);
    expect(result).toMatchObject({ due: 1, notified: 1 });
  });

  it("повторно для той же даты не напоминает, для новой даты напоминает", async () => {
    const reminded = lead("a", { callPlan: { purpose: "after_estimate", attempt: 1, createdAt: "x", remindedFor: touch } });
    const moved = lead("b", { callPlan: { purpose: "retry", attempt: 2, createdAt: "y", remindedFor: "2026-12-05T18:59:59.999Z" } });
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([reminded, moved]);
    const result = await runCallReminders(NOW);
    expect(notifyCoordinator).toHaveBeenCalledTimes(1);
    expect(notifyCoordinator).toHaveBeenCalledWith("call_due", expect.objectContaining({ id: "b" }));
    expect(result.notified).toBe(1);
  });

  it("если Telegram не настроен, лид не помечается напомненным: напомним, когда настроят", async () => {
    (notifyCoordinator as jest.Mock).mockResolvedValue({ status: "skipped", reason: "not-configured" });
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([lead("a")]);
    const result = await runCallReminders(NOW);
    expect(markCallReminded).not.toHaveBeenCalled();
    expect(result.notified).toBe(0);
  });

  it("сбой Telegram у одного лида не останавливает остальных", async () => {
    (notifyCoordinator as jest.Mock).mockRejectedValueOnce(new Error("сеть")).mockResolvedValue({ status: "sent" });
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([lead("a"), lead("b")]);
    const result = await runCallReminders(NOW);
    expect(markCallReminded).toHaveBeenCalledTimes(1);
    expect(markCallReminded).toHaveBeenCalledWith("b", touch);
    expect(result.notified).toBe(1);
  });

  it("готовит темы заранее, но не больше лимита новых за прогон", async () => {
    const many = Array.from({ length: MAX_BRIEFS_PER_RUN + 3 }, (_, i) => lead(`l${i}`));
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue(many);
    const result = await runCallReminders(NOW);
    expect(result.briefsPrepared).toBe(MAX_BRIEFS_PER_RUN);
    expect(ensureAiBrief).toHaveBeenCalledTimes(MAX_BRIEFS_PER_RUN);
  });

  it("уже готовые темы в лимит не входят", async () => {
    (ensureAiBrief as jest.Mock).mockResolvedValueOnce(old()).mockResolvedValueOnce(old()).mockResolvedValue(fresh());
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue(Array.from({ length: 4 }, (_, i) => lead(`l${i}`)));
    const result = await runCallReminders(NOW);
    expect(ensureAiBrief).toHaveBeenCalledTimes(4);
    expect(result.briefsPrepared).toBe(2);
  });

  it("первый отказ ИИ (лимит) прекращает подготовку, но напоминания уже отправлены", async () => {
    (ensureAiBrief as jest.Mock).mockResolvedValue(null);
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([lead("a"), lead("b"), lead("c")]);
    const result = await runCallReminders(NOW);
    expect(ensureAiBrief).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ due: 3, notified: 3, briefsPrepared: 0 });
  });

  it("исключение при подготовке темы не роняет прогон", async () => {
    (ensureAiBrief as jest.Mock).mockRejectedValue(new Error("база"));
    (getLeadsWithDueCalls as jest.Mock).mockResolvedValue([lead("a"), lead("b")]);
    await expect(runCallReminders(NOW)).resolves.toMatchObject({ notified: 2 });
    expect(ensureAiBrief).toHaveBeenCalledTimes(1);
  });
});
