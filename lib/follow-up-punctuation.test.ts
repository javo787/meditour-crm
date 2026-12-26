import { sendWhatsAppText } from "@/lib/evolution";
import { getMessages } from "@/lib/db";
import { runFollowUpCheck, sendDay0 } from "./follow-up";
import type { Lead } from "@/lib/types";

jest.mock("@/lib/db", () => ({ addMessage: jest.fn(), getMessages: jest.fn(), updateLead: jest.fn() }));
jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: jest.fn() }));
jest.mock("@/lib/telegram-alerts", () => ({ notifyCoordinator: jest.fn() }));

const lead = (followUpStep: number) =>
  ({ id: "1", phone: "992900000000", stage: "estimate_sent", estimateSentAt: "2020-01-01T00:00:00Z", followUpStep }) as Lead;
const lastSent = () => (sendWhatsAppText as jest.Mock).mock.calls.at(-1)?.[1] as string;

describe("автоматические напоминания уходят без точки в конце", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getMessages as jest.Mock).mockResolvedValue([]);
  });

  it("день 0", async () => {
    await sendDay0(lead(0));
    expect(lastSent()).not.toMatch(/\.$/);
  });

  it.each([0, 1, 2])("следующий шаг после %i", async (step) => {
    await expect(runFollowUpCheck(lead(step))).resolves.toBe("sent");
    expect(lastSent()).not.toMatch(/\.$/);
  });
});
