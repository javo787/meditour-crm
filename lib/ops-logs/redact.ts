// Очистка строк журнала. Применяется ДО записи в базу и ещё раз при показе (повторный
// проход безопасен: результат первого прохода второй не меняет).
//
// Что убирается:
//   * секреты: известные значения из окружения (точное совпадение), заголовки
//     Authorization/Cookie, пары «ключ: значение» (token, apikey, password…), параметры
//     адреса (?key=…), пароль в адресе подключения, токены известных форматов;
//   * телефоны: остаются код страны и последние 4 цифры (номера в JID, с плюсом и в полях phone/number…);
//   * имя в WhatsApp (pushName).
// Чего НЕ делает: текст сообщений пациентов в свободной форме не вычищается — приложение
// его в журнал не пишет (только длину), но другой источник может. Поэтому доступ закрыт паролем.

import type { LogLevel } from "./types";

export const MASK = "[скрыто]";
export const NAME_MASK = "[имя скрыто]";
/** Длиннее — обрезаем: и чтобы база не пухла, и чтобы регулярные выражения не работали на мегабайтах. */
export const MAX_LINE_LENGTH = 4000;

const MIN_SECRET_LENGTH = 8;
const SECRET_ENV_NAMES = [
  "EVOLUTION_API_KEY",
  "GEMINI_API_KEY",
  "DEMO_COORDINATOR_PASSWORD",
  "LOGS_PASSWORD",
  "LOG_INGEST_SECRET",
  "NEXTAUTH_SECRET",
  "CRON_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "INSTAGRAM_ACCESS_TOKEN",
  "INSTAGRAM_APP_SECRET",
  "INSTAGRAM_VERIFY_TOKEN",
  "MONGODB_URI",
] as const;

/** Значения секретов из окружения; длинные раньше, чтобы адрес подключения заменялся целиком. */
function knownSecrets(): string[] {
  const found = new Set<string>();
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (value && value.length >= MIN_SECRET_LENGTH) found.add(value);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// Остаются перенос строки и табуляция: многострочный вывод (стек ошибки) читается как есть.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const HEADER_VALUE =
  /(["']?\b(?:proxy-authorization|authorization|set-cookie|cookie)["']?\s*[:=]\s*)(["']?)([^\r\n"']*)/gi;

const SECRET_KEYS = [
  "api[-_ ]?key",
  "x-api-key",
  "access[-_ ]?token",
  "refresh[-_ ]?token",
  "id[-_ ]?token",
  "auth[-_ ]?token",
  "token",
  "secret",
  "client[-_ ]?secret",
  "app[-_ ]?secret",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "signature",
  "x-hub-signature(?:-256)?",
  "private[-_ ]?key",
  "verify[-_ ]?token",
].join("|");

// Значение: строка в кавычках или «слово» до пробела/запятой/скобки. С «[» значение не
// начинается — так уже скрытое «[скрыто]» не обрабатывается второй раз.
const KEY_VALUE = new RegExp(
  `(["']?\\b(?:${SECRET_KEYS})["']?\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s,;&)}\\]"'\\[][^\\s,;&)}\\]"']*)`,
  "gi",
);
const QUERY_SECRET =
  /([?&](?:key|api_key|apikey|token|access_token|refresh_token|signature|secret|password|verify_token|hub\.verify_token)=)([^&\s"'#]+)/gi;

const TOKEN_FORMATS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{30,}/g, // токен бота Telegram (в адресе после «bot»)
  /\bAIza[0-9A-Za-z_-]{30,}/g, // ключ Google
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, // GitHub
  /\bsk-[A-Za-z0-9_-]{20,}/g, // ключи вида sk-…
];

const PUSH_NAME = /(["']?\bpushName["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}[][^\s,;}]*)/gi;

const PHONE_PLUS = /\+(\d{9,15})(?!\d)/g;
const PHONE_JID = /(?<!\d)(\d{9,15})(?=@(?:s\.whatsapp\.net|c\.us|lid)\b)/g;
const PHONE_KEY =
  /(["']?\b(?:phone(?:[_ ]?number)?|number|msisdn|tel|wuid|owner|senderPn|remoteJidAlt|remoteJid|participant|jid|wa_id)["']?\s*[:=]\s*["']?\+?)(\d{9,15})(?!\d)/gi;

function maskDigits(digits: string): string {
  if (digits.length <= 6) return "•".repeat(digits.length);
  const head = digits.length >= 10 ? 3 : 2; // код страны
  return digits.slice(0, head) + "•".repeat(digits.length - head - 4) + digits.slice(-4);
}

function keepQuotes(value: string, mask: string): string {
  if (value.startsWith('"')) return `"${mask}"`;
  if (value.startsWith("'")) return `'${mask}'`;
  return mask;
}

/** Строка журнала → безопасный для показа вид. Ничего не бросает. */
export function redactLine(input: unknown): string {
  let text = typeof input === "string" ? input : String(input ?? "");
  text = text.replace(/\r\n?/g, "\n");
  if (text.length > MAX_LINE_LENGTH) text = `${text.slice(0, MAX_LINE_LENGTH)}…`;
  text = text.replace(ANSI, "").replace(CONTROL, "");

  for (const secret of knownSecrets()) {
    if (text.includes(secret)) text = text.split(secret).join(MASK);
  }

  text = text
    .replace(URL_CREDENTIALS, `$1${MASK}@`)
    .replace(BEARER, `$1 ${MASK}`)
    .replace(HEADER_VALUE, (_m, prefix: string, quote: string) => `${prefix}${quote}${MASK}`)
    .replace(KEY_VALUE, (_m, prefix: string, value: string) => prefix + keepQuotes(value, MASK))
    .replace(QUERY_SECRET, `$1${MASK}`);
  for (const pattern of TOKEN_FORMATS) text = text.replace(pattern, MASK);

  return text
    .replace(PUSH_NAME, (_m, prefix: string, value: string) => prefix + keepQuotes(value, NAME_MASK))
    .replace(PHONE_PLUS, (_m, digits: string) => `+${maskDigits(digits)}`)
    .replace(PHONE_JID, (_m, digits: string) => maskDigits(digits))
    .replace(PHONE_KEY, (_m, prefix: string, digits: string) => prefix + maskDigits(digits));
}

const PINO_LEVELS: Record<string, LogLevel> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  log: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  fatal: "error",
};

/** Уровень по тексту строки: JSON из pino (Baileys), метки ERROR/WARN/DEBUG (Evolution, наш логгер). */
export function inferLevel(message: string): LogLevel {
  const text = message.trimStart();
  if (text.startsWith("{")) {
    try {
      const level = (JSON.parse(text) as { level?: unknown }).level;
      if (typeof level === "number") {
        return level >= 50 ? "error" : level >= 40 ? "warn" : level >= 30 ? "info" : "debug";
      }
      if (typeof level === "string" && PINO_LEVELS[level.toLowerCase()]) {
        return PINO_LEVELS[level.toLowerCase()];
      }
    } catch {
      // не JSON — разберём как обычный текст
    }
  }
  if (/\b(?:ERROR|FATAL|CRITICAL|SEVERE)\b/.test(message)) return "error";
  if (/\b(?:WARN|WARNING)\b/.test(message)) return "warn";
  if (/\b(?:DEBUG|VERBOSE|TRACE)\b/.test(message)) return "debug";
  return "info";
}
