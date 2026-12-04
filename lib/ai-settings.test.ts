import { getDb } from "@/lib/mongodb";

import { getAiSettings, isPromptCacheEnabled, resetAiSettingsMemo, updateAiSettings } from "./ai-settings";

jest.mock("@/lib/mongodb", () => ({ getDb: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

type Doc = { _id: string; promptCacheEnabled?: unknown };

function fakeSettings(initial: Doc[] = []) {
  const docs = new Map(initial.map((d) => [d._id, { ...d }]));
  const col = {
    findOne: jest.fn(async (filter: { _id: string }) => docs.get(filter._id) ?? null),
    updateOne: jest.fn(async (filter: { _id: string }, update: { $set: Record<string, unknown> }) => {
      docs.set(filter._id, { ...(docs.get(filter._id) ?? { _id: filter._id }), ...update.$set });
    }),
  };
  (getDb as jest.Mock).mockResolvedValue({ collection: () => col });
  return col;
}

beforeEach(() => {
  jest.clearAllMocks();
  resetAiSettingsMemo();
  jest.restoreAllMocks();
});

describe("getAiSettings", () => {
  it("без сохранённых настроек кэш выключен", async () => {
    fakeSettings();
    await expect(getAiSettings()).resolves.toEqual({ promptCacheEnabled: false });
    await expect(isPromptCacheEnabled()).resolves.toBe(false);
  });

  it("читает отдельный документ «ai», а не документ команды", async () => {
    const col = fakeSettings([{ _id: "team" }, { _id: "ai", promptCacheEnabled: true }]);
    await expect(isPromptCacheEnabled()).resolves.toBe(true);
    expect(col.findOne).toHaveBeenCalledWith({ _id: "ai" });
  });

  it("включает кэш только настоящее true: строка, число и прочее — выключено", async () => {
    for (const value of ["true", "false", 1, {}, null]) {
      resetAiSettingsMemo();
      fakeSettings([{ _id: "ai", promptCacheEnabled: value }]);
      await expect(isPromptCacheEnabled()).resolves.toBe(false);
    }
  });

  it("не ходит в базу на каждое сообщение: 30 секунд берёт из памяти, потом читает заново", async () => {
    const col = fakeSettings([{ _id: "ai", promptCacheEnabled: true }]);
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);

    await getAiSettings();
    await getAiSettings();
    expect(col.findOne).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 30_001);
    await getAiSettings();
    expect(col.findOne).toHaveBeenCalledTimes(2);
  });

  it("сбой базы не бросает исключение: кэш выключен, а следующая попытка читает снова", async () => {
    (getDb as jest.Mock).mockRejectedValueOnce(new Error("нет связи"));
    await expect(isPromptCacheEnabled()).resolves.toBe(false);

    const col = fakeSettings([{ _id: "ai", promptCacheEnabled: true }]);
    await expect(isPromptCacheEnabled()).resolves.toBe(true);
    expect(col.findOne).toHaveBeenCalledTimes(1);
  });
});

describe("updateAiSettings", () => {
  it("записывает значение в документ «ai» с upsert и сразу отдаёт его в этом процессе", async () => {
    const col = fakeSettings();
    await expect(isPromptCacheEnabled()).resolves.toBe(false);

    const saved = await updateAiSettings({ promptCacheEnabled: true });

    expect(col.updateOne).toHaveBeenCalledWith({ _id: "ai" }, { $set: { promptCacheEnabled: true } }, { upsert: true });
    expect(saved).toEqual({ promptCacheEnabled: true });
    // без ожидания 30 секунд
    await expect(isPromptCacheEnabled()).resolves.toBe(true);
  });

  it("выключение тоже действует сразу", async () => {
    fakeSettings([{ _id: "ai", promptCacheEnabled: true }]);
    await expect(isPromptCacheEnabled()).resolves.toBe(true);

    await updateAiSettings({ promptCacheEnabled: false });

    await expect(isPromptCacheEnabled()).resolves.toBe(false);
  });

  it("не затрагивает документ команды", async () => {
    const col = fakeSettings([{ _id: "team" }]);
    await updateAiSettings({ promptCacheEnabled: true });
    for (const call of col.updateOne.mock.calls) expect(call[0]).toEqual({ _id: "ai" });
  });
});
