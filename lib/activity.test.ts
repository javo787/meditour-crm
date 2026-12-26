import { describeActivity, visitor } from "./activity";

describe("activity", () => {
  it("describes what the partner did", () => {
    expect(describeActivity({ kind: "view", path: "/dashboard/leads/7" }, "Тест")).toBe("Открыл: карточка пациента — Тест");
    expect(describeActivity({ kind: "action", path: "/api/leads/7/documents/2", method: "DELETE" })).toBe("Удалил: документы и файлы");
  });

  it("takes the first forwarded address and names the device", () => {
    const seen = visitor({ "x-forwarded-for": "1.2.3.4, 10.0.0.1", "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/130" });
    expect(seen).toEqual({ ip: "1.2.3.4", device: "Android, Chrome" });
  });
});
