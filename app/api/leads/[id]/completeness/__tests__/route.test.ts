import { getCompletenessReport, getLead } from "@/lib/db";
import { LeadNotFoundError, NothingToCheckError, runCompletenessCheck } from "@/lib/completeness-service";

import { GET, POST } from "../route";

jest.mock("@/lib/db", () => ({ getCompletenessReport: jest.fn(), getLead: jest.fn() }));
jest.mock("@/lib/completeness-service", () => {
  class LeadNotFoundError extends Error {
    constructor(message = "Лид не найден") {
      super(message);
    }
  }
  class NothingToCheckError extends Error {
    constructor(message = "Нечего проверять") {
      super(message);
    }
  }
  return { LeadNotFoundError, NothingToCheckError, runCompletenessCheck: jest.fn() };
});
jest.mock("@/lib/logger", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));

const ctx = { params: { id: "lead1" } };
const request = new Request("http://localhost/api/leads/lead1/completeness");

beforeEach(() => jest.resetAllMocks());

describe("GET /api/leads/[id]/completeness", () => {
  it("отдаёт сохранённый отчёт или null", async () => {
    (getLead as jest.Mock).mockResolvedValue({ id: "lead1" });
    (getCompletenessReport as jest.Mock).mockResolvedValue({ score: 80 });
    expect(await (await GET(request, ctx)).json()).toEqual({ report: { score: 80 } });

    (getCompletenessReport as jest.Mock).mockResolvedValue(null);
    expect(await (await GET(request, ctx)).json()).toEqual({ report: null });
  });

  it("нет лида — 404", async () => {
    (getLead as jest.Mock).mockResolvedValue(undefined);
    expect((await GET(request, ctx)).status).toBe(404);
  });
});

describe("POST /api/leads/[id]/completeness", () => {
  it("запускает ручную проверку и отдаёт отчёт", async () => {
    (runCompletenessCheck as jest.Mock).mockResolvedValue({ score: 55 });
    const res = await POST(request, ctx);
    expect(res.status).toBe(200);
    expect(runCompletenessCheck).toHaveBeenCalledWith("lead1", "manual");
    expect(await res.json()).toEqual({ report: { score: 55 } });
  });

  it("нет лида — 404, нечего проверять — 400 с понятным текстом", async () => {
    (runCompletenessCheck as jest.Mock).mockRejectedValueOnce(new LeadNotFoundError());
    expect((await POST(request, ctx)).status).toBe(404);

    (runCompletenessCheck as jest.Mock).mockRejectedValueOnce(new NothingToCheckError());
    const res = await POST(request, ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Нечего проверять");
  });

  it("сбой ИИ — 502 без технических подробностей", async () => {
    (runCompletenessCheck as jest.Mock).mockRejectedValue(new Error("Gemini API вернул 429: quota"));
    const res = await POST(request, ctx);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toBe("Не удалось проверить — попробуйте ещё раз");
    expect(JSON.stringify(body)).not.toMatch(/gemini|429|quota/i);
  });
});
