import { NextResponse } from "next/server";
import { withAuth } from "next-auth/middleware";

import { isSettingsHidden } from "@/lib/restricted";

export default withAuth(
  function middleware(req) {
    const { pathname } = req.nextUrl;
    const isSettings = pathname.startsWith("/dashboard/settings") || pathname.startsWith("/api/settings");
    if (!isSettings || !isSettingsHidden(req.headers, req.nextauth.token?.role)) return;
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Нет доступа" }, { status: 403 });
    const url = req.nextUrl.clone();
    url.pathname = "/dashboard";
    url.search = "";
    return NextResponse.redirect(url);
  },
  { pages: { signIn: "/login" } },
);

// Вне проверки входа остаются только адреса, которые вызывают не люди, а внешние системы
// со своей защитой: вебхуки, cron (CRON_SECRET) и приём журнала с машины (LOG_INGEST_SECRET).
export const config = {
  matcher: [
    "/dashboard/:path*",
    "/api/((?!auth|whatsapp-webhook|instagram-webhook|cron|logs-ingest).*)"
  ],
};
