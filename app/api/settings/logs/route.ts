import { NextRequest, NextResponse } from "next/server";

import { createLogger } from "@/lib/logger";
import { ACCESS_COOKIE, getAccessConfig, isAccessTokenValid } from "@/lib/ops-logs/access";
import { isLogCursor } from "@/lib/ops-logs/ids";
import { queryLogs, sourcesInfo } from "@/lib/ops-logs/store";
import { isLogSource, RETENTION_DAYS, type LogLevel } from "@/lib/ops-logs/types";

export const dynamic = "force-dynamic";

const log = createLogger("logs-view");
const NO_STORE = { "Cache-Control": "no-store" };

const MIN_LEVELS: Record<string, LogLevel | undefined> = { all: undefined, warn: "warn", error: "error" };

// Чтение журнала. Вход в CRM проверяет middleware; здесь — второй замок: подписанная кука,
// которую выдаёт /unlock после правильного пароля раздела.
export async function GET(request: NextRequest) {
  const config = getAccessConfig();
  if (!config.ok) {
    return NextResponse.json(
      { locked: true, configured: false, reason: config.reason },
      { status: 503, headers: NO_STORE },
    );
  }
  if (!isAccessTokenValid(request.cookies.get(ACCESS_COOKIE)?.value, config)) {
    return NextResponse.json({ locked: true, configured: true }, { status: 401, headers: NO_STORE });
  }

  const params = request.nextUrl.searchParams;
  const sourceParam = params.get("source") ?? "all";
  const levelParam = params.get("level") ?? "all";
  const before = params.get("before");
  const after = params.get("after");
  const limitParam = params.get("limit");

  const source = sourceParam === "all" ? undefined : isLogSource(sourceParam) ? sourceParam : null;
  const badCursor = (before && !isLogCursor(before)) || (after && !isLogCursor(after));
  if (source === null || badCursor || !(levelParam in MIN_LEVELS)) {
    return NextResponse.json({ error: "Некорректные параметры" }, { status: 400, headers: NO_STORE });
  }

  try {
    const [page, sources] = await Promise.all([
      queryLogs({
        source,
        minLevel: MIN_LEVELS[levelParam],
        q: params.get("q") ?? undefined,
        before: before ?? undefined,
        after: after ?? undefined,
        limit: limitParam ? Number(limitParam) : undefined,
      }),
      // Время последних записей нужно только при первой загрузке, не на «ещё» и не на «следить».
      before || after ? Promise.resolve(null) : sourcesInfo(),
    ]);
    return NextResponse.json(
      {
        items: page.items,
        hasMore: page.hasMore,
        truncated: page.truncated,
        sources,
        retentionDays: RETENTION_DAYS,
        serverTime: new Date().toISOString(),
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    log.error("не удалось прочитать журнал", { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: "Не удалось прочитать журнал" }, { status: 500, headers: NO_STORE });
  }
}
