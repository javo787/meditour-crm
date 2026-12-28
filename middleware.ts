import { NextResponse } from "next/server";
import { withAuth } from "next-auth/middleware";

import { areSectionsHidden, isSectionPath } from "@/lib/hidden-sections";
import { isSettingsHidden } from "@/lib/restricted";

export default withAuth(
  function middleware(req, event) {
    const { pathname } = req.nextUrl;
    const toFunnel = () => {
      const url = req.nextUrl.clone();
      url.pathname = "/dashboard";
      url.search = "";
      return NextResponse.redirect(url);
    };
    if (isSectionPath(pathname) && areSectionsHidden(req.headers)) {
      return pathname.startsWith("/api/") ? NextResponse.json({ error: "Раздел отключён" }, { status: 404 }) : toFunnel();
    }
    // Изменения партнёра пишем в журнал действий. Базы здесь нет, поэтому зовём свой же маршрут.
    if (
      req.nextauth.token?.role === "partner" &&
      pathname.startsWith("/api/") &&
      pathname !== "/api/activity" &&
      !["GET", "HEAD", "OPTIONS"].includes(req.method)
    ) {
      event.waitUntil(
        fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/activity`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: req.headers.get("cookie") ?? "",
            "user-agent": req.headers.get("user-agent") ?? "",
            "x-forwarded-for": req.headers.get("x-forwarded-for") ?? "",
          },
          body: JSON.stringify({ path: pathname, method: req.method }),
        }).catch((err) => console.error("[activity] middleware:", String(err))),
      );
    }
    const isSettings = pathname.startsWith("/dashboard/settings") || pathname.startsWith("/api/settings");
    if (!isSettings || !isSettingsHidden(req.headers, req.nextauth.token?.role)) return;
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Нет доступа" }, { status: 403 });
    return toFunnel();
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
