import { getAiSettings, updateAiSettings } from "@/lib/ai-settings";

import { GET, PATCH } from "../route";

jest.mock("@/lib/ai-settings", () => ({
  getAiSettings: jest.fn(),
  updateAiSettings: jest.fn(),
}));

const patch = (body: unknown) =>
  PATCH(new Request("http://localhost/api/settings/ai", { method: "PATCH", body: typeof body === "string" ? body : JSON.stringify(body) }));

beforeEach(() => {
  jest.clearAllMocks();
});

describe("/api/settings/ai", () => {
  it("GET отдаёт текущие настройки", async () => {
    (getAiSettings as jest.Mock).mockResolvedValue({ promptCacheEnabled: false });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ promptCacheEnabled: false });
  });

  it("PATCH включает кэш и отдаёт сохранённое значение", async () => {
    (updateAiSettings as jest.Mock).mockResolvedValue({ promptCacheEnabled: true });
    const res = await patch({ promptCacheEnabled: true });
    expect(res.status).toBe(200);
    expect(updateAiSettings).toHaveBeenCalledWith({ promptCacheEnabled: true });
    expect(await res.json()).toEqual({ promptCacheEnabled: true });
  });

  it("PATCH не принимает не-булево значение и битый JSON", async () => {
    for (const body of [{ promptCacheEnabled: "yes" }, { promptCacheEnabled: 1 }, "{oops", "null"]) {
      const res = await patch(body);
      expect(res.status).toBe(400);
    }
    expect(updateAiSettings).not.toHaveBeenCalled();
  });

  it("PATCH при сбое базы отвечает 500 с понятным текстом", async () => {
    (updateAiSettings as jest.Mock).mockRejectedValue(new Error("нет связи"));
    const res = await patch({ promptCacheEnabled: true });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain("Не удалось сохранить");
  });
});
