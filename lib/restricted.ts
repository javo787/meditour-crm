// Когда раздел «Настройки» скрыт и закрыт: вход по паролю партнёра
// или заход через домен, который отдан партнёру.
const DEFAULT_HIDDEN_HOSTS = "meditur.duckdns.org";

export function isSettingsHidden(headers: { get(name: string): string | null }, role?: unknown): boolean {
  if (role === "partner") return true;
  const hidden = (process.env.SETTINGS_HIDDEN_HOSTS || DEFAULT_HIDDEN_HOSTS)
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [headers.get("host"), headers.get("x-forwarded-host")].some((value) =>
    (value ?? "").split(",").some((h) => hidden.includes(h.trim().toLowerCase().replace(/:\d+$/, ""))),
  );
}
