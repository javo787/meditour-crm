import { NextRequest, NextResponse } from "next/server";

import { createLogger } from "@/lib/logger";
import {
  ACCESS_COOKIE,
  ACCESS_TTL_SEC,
  clientKey,
  getAccessConfig,
  issueAccessToken,
  sameSecret,
  unlockLimiter,
} from "@/lib/ops-logs/access";

export const dynamic = "force-dynamic";

const log = createLogger("logs-access");
const NO_STORE = { "Cache-Control": "no-store" };
const MAX_PASSWORD_LENGTH = 200;

// Ввод пароля раздела. Неудачные попытки считаются (на клиента и на всех сразу); пока лимит
// исчерпан, не отвечаем даже на верный пароль. Сам пароль в журнал не попадает.
export async function POST(request: NextRequest) {
  const config = getAccessConfig();
  if (!config.ok) {
    log.error("раздел «Журналы» закрыт: пароль не настроен", { reason: config.reason });
    return NextResponse.json({ error: "not_configured", reason: config.reason }, { status: 503, headers: NO_STORE });
  }

  const client = clientKey(request.headers);
  const gate = unlockLimiter.check(client);
  if (!gate.allowed) {
    log.warn("ввод пароля раздела «Журналы» заблокирован: слишком много неудачных попыток", { client });
    return NextResponse.json(
      { error: "rate_limited", retryAfterSec: gate.retryAfterSec },
      { status: 429, headers: { ...NO_STORE, "Retry-After": String(gate.retryAfterSec) } },
    );
  }

  let password = "";
  try {
    const body = (await request.json()) as { password?: unknown };
    if (typeof body.password === "string") password = body.password.slice(0, MAX_PASSWORD_LENGTH);
  } catch {
    // пустое или битое тело — считаем неверным паролем
  }

  if (!password || !sameSecret(password, config.password)) {
    unlockLimiter.fail(client);
    log.warn("неверный пароль раздела «Журналы»", { client });
    return NextResponse.json({ error: "wrong_password" }, { status: 401, headers: NO_STORE });
  }

  unlockLimiter.succeed(client);
  log.info("раздел «Журналы» открыт", { client });
  const response = NextResponse.json({ ok: true }, { headers: NO_STORE });
  response.cookies.set({
    name: ACCESS_COOKIE,
    value: issueAccessToken(config),
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    // Кука уходит только на адреса раздела, а не на все запросы CRM.
    path: "/api/settings/logs",
    maxAge: ACCESS_TTL_SEC,
  });
  return response;
}
