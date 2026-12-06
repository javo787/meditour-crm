import { getLeads } from "@/lib/db";
import { runCallReminders } from "@/lib/call-reminders";
import { runFollowUpCheck } from "@/lib/follow-up";

import { GET } from "../route";

jest.mock("@/lib/db", () => ({ getLeads: jest.fn() }));
jest.mock("@/lib/follow-up", () => ({ runFollowUpCheck: jest.fn() }));
jest.mock("@/lib/call-reminders", () => ({ runCallReminders: jest.fn() }));
jest.mock("@/lib/logger", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));

const call = (url = "http://localhost/api/cron/follow-up") => GET(new Request(url));

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.CRON_SECRET;
  (getLeads as jest.Mock).mockResolvedValue([]);
  (runCallReminders as jest.Mock).mockResolvedValue({ due: 2, notified: 2, briefsPrepared: 1 });
});
afterEach(() => {
  delete process.env.CRON_SECRET;
});

describe("GET /api/cron/follow-up", () => {
  it("тем же запуском напоминает о звонках и возвращает итог", async () => {
    (getLeads as jest.Mock).mockResolvedValueOnce([{ id: "a" }]).mockResolvedValueOnce([]);
    (runFollowUpCheck as jest.Mock).mockResolvedValue("sent");
    const body = await (await call()).json();
    expect(body).toEqual({ ok: true, sent: 1, escalated: 0, skipped: 0, total: 1, calls: { due: 2, notified: 2, briefsPrepared: 1 } });
  });

  it("сбой напоминаний не скрывает итог каденции", async () => {
    (runCallReminders as jest.Mock).mockRejectedValue(new Error("сбой"));
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, calls: null });
  });

  it("с секретом чужим запросам отвечает 401 и ничего не запускает", async () => {
    process.env.CRON_SECRET = "s3cret";
    expect((await call()).status).toBe(401);
    expect(runCallReminders).not.toHaveBeenCalled();
    expect((await call("http://localhost/api/cron/follow-up?secret=s3cret")).status).toBe(200);
  });
});
