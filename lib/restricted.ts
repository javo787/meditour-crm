// Когда раздел «Настройки» скрыт и закрыт: вход по паролю партнёра
// или заход через домен, который отдан партнёру.
const DEFAULT_HIDDEN_HOSTS = "meditur.duckdns.org";

type RequestHeaders = { get(name: string): string | null };

/** Пришёл ли запрос на один из доменов списка (через запятую); прокси может передавать домен в x-forwarded-host. */
export function requestIsFor(headers: RequestHeaders, hostList: string): boolean {
  const hosts = hostList
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [headers.get("host"), headers.get("x-forwarded-host")].some((value) =>
    (value ?? "").split(",").some((h) => hosts.includes(h.trim().toLowerCase().replace(/:\d+$/, ""))),
  );
}

export function isSettingsHidden(headers: RequestHeaders, role?: unknown): boolean {
  if (role === "partner") return true;
  return requestIsFor(headers, process.env.SETTINGS_HIDDEN_HOSTS || DEFAULT_HIDDEN_HOSTS);
}
