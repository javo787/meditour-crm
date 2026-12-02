import { isLogCursor, makeLogId, parseLogTimestamp } from "./ids";

describe("makeLogId", () => {
  it("сортируется как время, в том числе внутри одной миллисекунды", () => {
    const a = makeLogId(1_764_489_600_123, 5, "aaaaaaaa");
    const b = makeLogId(1_764_489_600_123, 6, "00000000");
    const c = makeLogId(1_764_489_600_124, 0, "00000000");
    const early = makeLogId(999_999_999_999, 0, "ffffffff"); // 12-значное время всё равно раньше
    expect([c, a, early, b].sort()).toEqual([early, a, b, c]);
  });

  it("даёт строку нужной формы, которую принимает проверка курсора", () => {
    const id = makeLogId(1_764_489_600_123, 42, "0a1b2c3d");
    expect(id).toBe("1764489600123000042-0a1b2c3d");
    expect(isLogCursor(id)).toBe(true);
  });
});

describe("isLogCursor", () => {
  it("пропускает только настоящие id", () => {
    expect(isLogCursor("1764489600123000042-0a1b2c3d4e5f")).toBe(true);
    for (const bad of ["", "abc", "1764489600123000042", "1764489600123000042-XYZ", "1764489600123000042-0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f", null, 5, undefined]) {
      expect(isLogCursor(bad)).toBe(false);
    }
  });
});

describe("parseLogTimestamp", () => {
  it("читает RFC 3339 с наносекундами (формат docker logs --timestamps)", () => {
    expect(parseLogTimestamp("2026-11-30T10:00:00.123456789Z")).toEqual({
      ms: Date.UTC(2026, 10, 30, 10, 0, 0, 123),
      subNs: 456_789,
    });
  });

  it("читает время без долей секунды и с короткими долями", () => {
    expect(parseLogTimestamp("2026-11-30T10:00:00Z")).toEqual({ ms: Date.UTC(2026, 10, 30, 10, 0, 0), subNs: 0 });
    expect(parseLogTimestamp("2026-11-30T10:00:00.5Z")).toEqual({ ms: Date.UTC(2026, 10, 30, 10, 0, 0, 500), subNs: 0 });
    expect(parseLogTimestamp("2026-11-30 10:00:00.000100Z")).toEqual({ ms: Date.UTC(2026, 10, 30, 10, 0, 0, 0), subNs: 100_000 });
  });

  it("учитывает часовой пояс; без пояса считает UTC", () => {
    expect(parseLogTimestamp("2026-11-30T15:00:00+05:00")?.ms).toBe(Date.UTC(2026, 10, 30, 10, 0, 0));
    expect(parseLogTimestamp("2026-11-30T15:00:00+0500")?.ms).toBe(Date.UTC(2026, 10, 30, 10, 0, 0));
    expect(parseLogTimestamp("2026-11-30T05:30:00-04:30")?.ms).toBe(Date.UTC(2026, 10, 30, 10, 0, 0));
    expect(parseLogTimestamp("2026-11-30T10:00:00")?.ms).toBe(Date.UTC(2026, 10, 30, 10, 0, 0));
  });

  it("отклоняет не-даты и невозможные даты", () => {
    for (const bad of ["", "вчера", "2026-13-01T00:00:00Z", "2026-02-31T00:00:00Z", "2026-11-30T25:00:00Z", "1999-01-01T00:00:00Z", "2026-11-30T10:00:00+99:00"]) {
      expect(parseLogTimestamp(bad)).toBeNull();
    }
  });
});
