const mockNotify = jest.fn(async (..._args: unknown[]) => ({ status: "sent" }));
const mockSend = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: (...args: unknown[]) => mockNotify(...args) }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn().mockReturnThis() }),
  newRequestId: () => "req",
}));
jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: (...args: unknown[]) => mockSend(...args) }));
const mockMessages = jest.fn();
jest.mock("@/lib/db", () => ({
  addMessage: jest.fn(async () => undefined),
  updateLead: jest.fn(async () => undefined),
  getMessages: (...args: unknown[]) => mockMessages(...args),
}));

import { addMessage, updateLead } from "@/lib/db";
import { runFollowUpCheck } from "@/lib/follow-up";
import type { Lead } from "@/lib/types";

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const callPlan = { purpose: "after_estimate" as const, attempt: 1, createdAt: daysAgo(1) };
const lead = (over: Partial<Lead> = {}) =>
  ({ id: "lead9", name: "Тест", phone: "992901234567", stage: "estimate_sent", aiPaused: false, estimateSentAt: daysAgo(3), followUpStep: 0, ...over }) as unknown as Lead;

beforeEach(() => {
  jest.clearAllMocks();
  mockMessages.mockResolvedValue([{ from: "ai", at: daysAgo(3) }]);
});

describe("каденция и задача «позвонить»", () => {
  it("без задачи звонка всё как раньше: через 3 дня тишины уходит сообщение", async () => {
    expect(await runFollowUpCheck(lead())).toBe("sent");
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("с задачей звонка автоматические сообщения не уходят: с пациентом говорит координатор", async () => {
    for (const days of [1, 3, 6]) {
      mockMessages.mockResolvedValue([{ from: "ai", at: daysAgo(days) }]);
      expect(await runFollowUpCheck(lead({ callPlan, estimateSentAt: daysAgo(days) }))).toBe("skipped");
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(addMessage).not.toHaveBeenCalled();
  });

  it("страховка остаётся: 10+ дней тишины с задачей звонка — эскалация и Telegram", async () => {
    mockMessages.mockResolvedValue([{ from: "ai", at: daysAgo(11) }]);
    expect(await runFollowUpCheck(lead({ callPlan, estimateSentAt: daysAgo(11) }))).toBe("escalated");
    expect(updateLead).toHaveBeenCalledWith("lead9", { aiPaused: true, followUpStep: 4 });
    expect(mockNotify).toHaveBeenCalledWith("escalation", expect.objectContaining({ id: "lead9" }));
    expect(mockSend).not.toHaveBeenCalled();
  });
});
