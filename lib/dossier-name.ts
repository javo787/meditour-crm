import { compareNames, looksLikeRealName, transliterate } from "@/lib/documents";
import type { PatientDocument } from "@/lib/types";

// Имя пациента для PDF-досье: в названии файла, на титульной странице и в подвале каждой страницы.
// Порядок: что ввёл координатор → сохранённый профиль → имя, прочитанное на документах →
// имя лида в чате. Чистые функции, чтобы сервер и экран выбирали имя одинаково.

// Обращения сравниваем уже после транслитерации («г-н» → «g-n»). «Kumari» не трогаем: это часть многих индийских имён.
const TITLES = /^(mr|mrs|ms|miss|mst|master|baby|dr|shri|smt|gospodin|gospozha|g-n|g-zha)\.?$/i;

/** Имя латиницей, слова с заглавной буквы, без обращений («Mr.», «г-н») и лишних символов. */
export function cleanName(raw: string): string {
  const words = transliterate(raw)
    .replace(/[^\p{L}\p{M}\s'’.-]/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[.'’-]+|[.'’-]+$/g, ""))
    .filter((w) => w && !TITLES.test(w));
  return words
    .map((w) => w.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase()))
    .join(" ");
}

/** Только буквы (кириллица/латиница), без цифр, ссылок, «WhatsApp» и «Контакт»: годится хотя бы как имя в файле. */
export function lenientName(raw: string): string {
  if (!raw || /\d|@|https?:|whatsapp|контакт|contact/i.test(raw)) return "";
  if (/[^\p{L}\p{M}\s'’.-]/u.test(raw)) return ""; // смайлики, скобки и прочие знаки — скорее ник, чем имя
  const cleaned = cleanName(raw);
  return cleaned.replace(/\s/g, "").length >= 3 ? cleaned : "";
}

/**
 * Имя, которое прочитано на документах пациента. Берём то, что подтверждается двумя и более документами
 * (с учётом разной транслитерации); если имя прочитано только на одном документе и другого нет — берём его.
 * Если документы называют разных людей и согласия нет — подсказки нет: лучше пусто, чем чужое имя.
 */
export function suggestNameFromDocuments(docs: Array<Pick<PatientDocument, "status" | "patientNameOnDoc">>): string | undefined {
  const names = docs
    .filter((d) => d.status === "done" && d.patientNameOnDoc)
    .map((d) => cleanName(d.patientNameOnDoc as string))
    .filter((n) => looksLikeRealName(n));
  if (names.length === 0) return undefined;

  const scored = Array.from(new Set(names)).map((candidate) => ({
    candidate,
    support: names.filter((n) => compareNames(candidate, n) === "match").length,
    exact: names.filter((n) => n === candidate).length,
  }));
  scored.sort(
    (a, b) =>
      b.support - a.support ||
      b.exact - a.exact ||
      b.candidate.split(" ").length - a.candidate.split(" ").length ||
      b.candidate.length - a.candidate.length
  );
  const best = scored[0];
  if (best.support >= 2) return best.candidate;
  // Один документ с именем — берём его, если других имён не нашлось (иначе документы спорят между собой).
  return names.length === 1 ? best.candidate : undefined;
}

export interface NameSources {
  /** То, что координатор ввёл на экране (или передал в запросе). */
  explicit?: string;
  /** Сохранённый профиль досье. */
  profileName?: string;
  docs?: Array<Pick<PatientDocument, "status" | "patientNameOnDoc">>;
  /** Имя контакта в чате. */
  leadName?: string;
}

/** Имя пациента для досье; пустая строка, если ничего подходящего нет. */
export function resolveDossierName({ explicit, profileName, docs = [], leadName = "" }: NameSources): string {
  return (
    explicit?.trim() ||
    profileName?.trim() ||
    suggestNameFromDocuments(docs) ||
    (looksLikeRealName(leadName) ? cleanName(leadName) : "") ||
    lenientName(leadName)
  );
}

/** Безопасное имя файла: «Dossier_Madina_Karimova.pdf», без имени — «Dossier_patient.pdf». */
export function dossierFileName(name: string): string {
  const safe = transliterate(name || "patient").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "patient";
  return `Dossier_${safe}.pdf`;
}

/** Имя файла из заголовка Content-Disposition (если сервер его прислал). */
export function fileNameFromDisposition(header: string | null | undefined): string | undefined {
  const match = header?.match(/filename="([^"\r\n]+)"/i);
  const name = match?.[1];
  return name && /^[\w.-]+$/.test(name) ? name : undefined;
}
