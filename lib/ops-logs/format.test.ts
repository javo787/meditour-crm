import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  closedReasonText,
  formatLogsForCopy,
  LEVEL_FILTER_LABELS,
  mergeById,
  mergeSources,
  SOURCE_FILTER_LABELS,
  SOURCE_SHORT_LABELS,
  type SourcesInfo,
} from "./format";
import type { LogEntry } from "./types";

function entry(n: number, patch: Partial<LogEntry> = {}): LogEntry {
  return {
    id: `${String(1_764_489_600_000 + n).padStart(13, "0")}000000-${n.toString(16).padStart(8, "0")}`,
    ts: new Date(1_764_489_600_000 + n).toISOString(),
    source: "app",
    level: "info",
    message: `запись ${n}`,
    ...patch,
  };
}

describe("formatLogsForCopy", () => {
  it("ставит старые записи сверху, время в UTC, уровень и источник — в квадратных скобках", () => {
    const text = formatLogsForCopy([
      entry(2, { source: "gateway", level: "error", message: "упало" }),
      entry(1, { message: "было раньше" }),
    ]);
    expect(text.split("\n")).toEqual([
      "2025-11-30T08:00:00.001Z [app] [INFO] было раньше",
      "2025-11-30T08:00:00.002Z [gateway] [ERROR] упало",
    ]);
  });

  it("сдвигает продолжение многострочной записи, чтобы стек не путался с новыми записями", () => {
    const text = formatLogsForCopy([entry(1, { message: "Error: x\n  at a\n  at b" })]);
    expect(text).toBe("2025-11-30T08:00:00.001Z [app] [INFO] Error: x\n      at a\n      at b");
  });

  it("на пустом списке даёт пустую строку, исходный список не портит", () => {
    expect(formatLogsForCopy([])).toBe("");
    const list = [entry(2), entry(1)];
    formatLogsForCopy(list);
    expect(list.map((e) => e.message)).toEqual(["запись 2", "запись 1"]);
  });
});

describe("mergeById", () => {
  const a = entry(3);
  const b = entry(2);
  const c = entry(1);

  it("дописывает старые вниз без повторов", () => {
    expect(mergeById([a, b], [b, c], "end").map((e) => e.message)).toEqual(["запись 3", "запись 2", "запись 1"]);
  });

  it("добавляет новые наверх без повторов и сохраняет порядок «новые сверху»", () => {
    const newer = [entry(5), entry(4)];
    expect(mergeById([a, b], [...newer, a], "start").map((e) => e.message)).toEqual([
      "запись 5",
      "запись 4",
      "запись 3",
      "запись 2",
    ]);
  });

  it("не меняет входные массивы", () => {
    const current = [a];
    mergeById(current, [b], "end");
    expect(current).toEqual([a]);
  });
});

describe("mergeSources", () => {
  const base: SourcesInfo = {
    app: { lastAt: "2025-11-30T08:00:00.000Z" },
    gateway: { lastAt: null },
    guard: { lastAt: null },
  };

  it("поднимает время последней записи только вперёд", () => {
    const next = mergeSources(base, [entry(5000, { source: "gateway" }), entry(-5000, { source: "app" })]);
    expect(next?.gateway.lastAt).toBe(new Date(1_764_489_605_000).toISOString());
    expect(next?.app.lastAt).toBe("2025-11-30T08:00:00.000Z");
    expect(base.gateway.lastAt).toBeNull(); // исходный объект не тронут
  });

  it("без исходных данных остаётся пустым", () => {
    expect(mergeSources(null, [entry(1)])).toBeNull();
  });
});

describe("тексты интерфейса", () => {
  // Правило проекта: страница настроек не называет провайдеров и узлов архитектуры.
  const FORBIDDEN = /\b(render|evolution|mongo(db)?|atlas|webhook|gateway|baileys|docker|vm|ssh|gce|google|gemini|nextauth)\b/i;

  it("подписи фильтров и пояснения нейтральны", () => {
    const texts = [
      ...Object.values(SOURCE_FILTER_LABELS),
      ...Object.values(SOURCE_SHORT_LABELS),
      ...Object.values(LEVEL_FILTER_LABELS),
      ...["missing", "short", "same", "secret", null].map(closedReasonText),
    ];
    for (const text of texts) expect(text).not.toMatch(FORBIDDEN);
  });

  it("видимые строки панели тоже: проверяем исходник на запрещённые слова вне идентификаторов", () => {
    const source = readFileSync(join(__dirname, "../../components/settings/logs-panel.tsx"), "utf8");
    // Видимый текст — это русские строки и JSX-текст; ищем запрещённые слова в строках с кириллицей.
    const russianLines = source.split("\n").filter((line) => /[А-Яа-яЁё]/.test(line));
    expect(russianLines.length).toBeGreaterThan(20);
    for (const line of russianLines) expect(line).not.toMatch(FORBIDDEN);
  });

  it("причины закрытия различаются и объясняют, что делать", () => {
    expect(closedReasonText("short")).toContain("10 символов");
    expect(closedReasonText("same")).toContain("совпадает");
    expect(closedReasonText("secret")).toContain("ключ");
    expect(closedReasonText("missing")).toContain("не настроен");
    expect(closedReasonText(null)).toContain("не настроен");
  });
});
