import { withAuth } from "next-auth/middleware";

export default withAuth({
  pages: {
    signIn: "/login",
  },
});

// Вне проверки входа остаются только адреса, которые вызывают не люди, а внешние системы
// со своей защитой: вебхуки, cron (CRON_SECRET) и приём журнала с машины (LOG_INGEST_SECRET).
export const config = {
  matcher: [
    "/dashboard/:path*",
    "/api/((?!auth|whatsapp-webhook|instagram-webhook|cron|logs-ingest).*)"
  ],
};
