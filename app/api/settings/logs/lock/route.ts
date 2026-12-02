import { NextResponse } from "next/server";

import { ACCESS_COOKIE } from "@/lib/ops-logs/access";

export const dynamic = "force-dynamic";

// «Закрыть доступ»: кука удаляется сразу, не дожидаясь конца часа.
export async function POST() {
  const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set({
    name: ACCESS_COOKIE,
    value: "",
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/api/settings/logs",
    maxAge: 0,
  });
  return response;
}
