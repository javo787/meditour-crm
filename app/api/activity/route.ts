import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

import { describeActivity, leadIdOf, readActivity, recordActivity, visitor } from "@/lib/activity";
import { getLead } from "@/lib/db";
import { ACCESS_COOKIE, getAccessConfig, isAccessTokenValid } from "@/lib/ops-logs/access";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// Запись: только действия партнёра (вход в CRM уже проверил middleware).
export async function POST(request: NextRequest) {
  if ((await getToken({ req: request }))?.role === "partner") {
    const body = await request.json().catch(() => null);
    if (typeof body?.path === "string") {
      const method = typeof body.method === "string" ? body.method.slice(0, 8) : undefined;
      await recordActivity({
        kind: method ? "action" : "view",
        path: body.path.slice(0, 200),
        method,
        ...visitor(Object.fromEntries(request.headers)),
      });
    }
  }
  return new NextResponse(null, { status: 204 });
}

// Чтение: не партнёр и открытый паролем раздел «Журналы».
export async function GET(request: NextRequest) {
  if ((await getToken({ req: request }))?.role === "partner") {
    return NextResponse.json({ error: "Нет доступа" }, { status: 403 });
  }
  const config = getAccessConfig();
  if (!config.ok || !isAccessTokenValid(request.cookies.get(ACCESS_COOKIE)?.value, config)) {
    return NextResponse.json({ locked: true }, { status: 401, headers: NO_STORE });
  }
  try {
    const { items, week } = await readActivity();
    const ids = Array.from(new Set(items.map((item) => leadIdOf(item.path)).filter((id): id is string => !!id)));
    const names = new Map(await Promise.all(ids.map(async (id) => [id, (await getLead(id))?.name] as const)));
    return NextResponse.json(
      { week, items: items.map((item) => ({ ...item, title: describeActivity(item, names.get(leadIdOf(item.path) ?? "")) })) },
      { headers: NO_STORE },
    );
  } catch {
    return NextResponse.json({ error: "Не удалось прочитать журнал" }, { status: 500, headers: NO_STORE });
  }
}
