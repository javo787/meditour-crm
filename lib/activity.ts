// Журнал действий партнёра: входы, открытые страницы и изменения. Хранится 90 дней.
import { getDb } from "@/lib/mongodb";

export const ACTIVITY_DAYS = 90;

export interface Activity {
  ts: Date;
  kind: "login" | "view" | "action";
  path: string;
  method?: string;
  ip: string;
  device: string;
}

let indexed = false;

async function collection() {
  const col = (await getDb()).collection<Activity>("partner_activity");
  if (!indexed) {
    await col.createIndex({ ts: 1 }, { expireAfterSeconds: ACTIVITY_DAYS * 86400 });
    indexed = true;
  }
  return col;
}

export function visitor(headers: Record<string, unknown>) {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const ua = text(headers["user-agent"]);
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : "другое";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox/.test(ua) ? "Firefox" : /Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : ua.slice(0, 30);
  return { ip: text(headers["x-forwarded-for"]).split(",")[0].trim() || "неизвестно", device: `${os}, ${browser}` };
}

export async function recordActivity(entry: Omit<Activity, "ts">): Promise<void> {
  try {
    await (await collection()).insertOne({ ...entry, ts: new Date() });
  } catch (err) {
    console.error("[activity] не удалось записать:", err instanceof Error ? err.message : err);
  }
}

export async function readActivity() {
  const col = await collection();
  const since = new Date(Date.now() - 7 * 86400 * 1000);
  const [items, week] = await Promise.all([
    col.find({}, { projection: { _id: 0 } }).sort({ ts: -1 }).limit(200).toArray(),
    col
      .aggregate<{ _id: string; kinds: string[] }>([
        { $match: { ts: { $gte: since } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$ts", timezone: "Asia/Dushanbe" } }, kinds: { $push: "$kind" } } },
      ])
      .toArray(),
  ]);
  const count = (kind: string) => week.reduce((sum, day) => sum + day.kinds.filter((k) => k === kind).length, 0);
  return { items, week: { days: week.length, logins: count("login"), views: count("view"), actions: count("action") } };
}

export const leadIdOf = (path: string) => path.match(/\/leads\/([^/]+)/)?.[1];

const SECTIONS: [RegExp, string][] = [
  [/\/leads\/[^/]+\/messages/, "сообщения пациенту"],
  [/\/leads\/[^/]+\/(documents|dossier|media)/, "документы и файлы"],
  [/\/leads\/[^/]+\/call/, "звонок"],
  [/\/leads\/[^/]+/, "карточка пациента"],
  [/\/leads/, "лиды"],
  [/\/plans/, "планы лечения"],
  [/\/touches/, "касания"],
  [/\/reactivation/, "возврат лидов"],
  [/\/settings/, "настройки (закрыто)"],
  [/\/team/, "команда"],
  [/^\/dashboard$/, "воронка"],
];

export function describeActivity(entry: Pick<Activity, "kind" | "path" | "method">, leadName?: string): string {
  if (entry.kind === "login") return "Вошёл в CRM";
  const section = SECTIONS.find(([pattern]) => pattern.test(entry.path))?.[1] ?? entry.path;
  const verb = entry.kind === "view" ? "Открыл" : entry.method === "DELETE" ? "Удалил" : entry.method === "POST" ? "Отправил или создал" : "Изменил";
  return `${verb}: ${section}${leadName ? ` — ${leadName}` : ""}`;
}
