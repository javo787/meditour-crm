import { createLogger } from "@/lib/logger";
import { getDb } from "@/lib/mongodb";

const log = createLogger("ai-settings");

// Настройки ИИ живут в той же коллекции Settings, что и команда, но отдельным
// документом: правка одного не затрагивает другой.
const AI_DOC_ID = "ai";

/** Как долго держим прочитанные настройки в памяти: ИИ вызывается на каждое сообщение пациента. */
const MEMO_MS = 30_000;

export interface AiSettings {
  /**
   * Кэш инструкции бота на стороне ИИ-сервиса. Работает только на платном тарифе:
   * на бесплатном создание кэша всегда отклоняется, и запрос тратится впустую.
   * Поэтому по умолчанию выключено — включается вручную после подключения оплаты.
   */
  promptCacheEnabled: boolean;
}

export const DEFAULT_AI_SETTINGS: AiSettings = { promptCacheEnabled: false };

interface AiSettingsDoc {
  _id: string;
  promptCacheEnabled?: unknown;
}

async function settingsCollection() {
  const db = await getDb();
  return db.collection<AiSettingsDoc>("Settings");
}

let memo: { value: AiSettings; at: number } | null = null;

function fromDoc(doc: AiSettingsDoc | null): AiSettings {
  // Только настоящее true включает кэш; строка «false», 1 и прочее — выключено.
  return { promptCacheEnabled: doc?.promptCacheEnabled === true };
}

/**
 * Текущие настройки ИИ. Никогда не бросает: сбой чтения не должен мешать ответу пациенту,
 * в таком случае действуют значения по умолчанию (кэш выключен).
 */
export async function getAiSettings(): Promise<AiSettings> {
  const now = Date.now();
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  try {
    const col = await settingsCollection();
    const value = fromDoc(await col.findOne({ _id: AI_DOC_ID }));
    memo = { value, at: now };
    return value;
  } catch (err) {
    log.warn("не удалось прочитать настройки ИИ — действуют значения по умолчанию", { err: String(err) });
    return { ...DEFAULT_AI_SETTINGS };
  }
}

export async function isPromptCacheEnabled(): Promise<boolean> {
  return (await getAiSettings()).promptCacheEnabled;
}

/**
 * Сохраняет настройки. В этом процессе новое значение действует сразу;
 * другой экземпляр сервиса (если он есть) подхватит его не позже чем через полминуты.
 */
export async function updateAiSettings(patch: Partial<AiSettings>): Promise<AiSettings> {
  const col = await settingsCollection();
  await col.updateOne({ _id: AI_DOC_ID }, { $set: patch }, { upsert: true });
  memo = null;
  const value = fromDoc(await col.findOne({ _id: AI_DOC_ID }));
  memo = { value, at: Date.now() };
  return value;
}

/** Только для тестов: сбрасывает память процесса. */
export function resetAiSettingsMemo(): void {
  memo = null;
}
