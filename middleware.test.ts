import { NextRequest, type NextFetchEvent } from "next/server";

import middleware, { config } from "./middleware";

// Проверку входа здесь отключаем: проверяем то, что делает сама функция для вошедшего человека.
jest.mock("next-auth/middleware", () => ({ withAuth: (fn: unknown) => fn }));

// Тот же шаблон, по которому Next.js решает, какие пути проходят через middleware (проверка входа).
const apiMatcher = new RegExp("^" + config.matcher[1] + "$");

describe("middleware matcher", () => {
  it("leaves the public webhooks out of the sign-in check", () => {
    expect(apiMatcher.test("/api/instagram-webhook")).toBe(false);
    expect(apiMatcher.test("/api/whatsapp-webhook")).toBe(false);
  });

  it("keeps the other API routes, including the Instagram settings, under the sign-in check", () => {
    expect(apiMatcher.test("/api/leads")).toBe(true);
    expect(apiMatcher.test("/api/settings/instagram")).toBe(true);
  });

  it("leaves only the machine-to-machine log intake out of the sign-in check", () => {
    expect(apiMatcher.test("/api/logs-ingest")).toBe(false);
    // Просмотр журнала — для людей: сначала вход в CRM, потом ещё и пароль раздела.
    expect(apiMatcher.test("/api/settings/logs")).toBe(true);
    expect(apiMatcher.test("/api/settings/logs/unlock")).toBe(true);
    expect(apiMatcher.test("/api/settings/logs/lock")).toBe(true);
  });
});

describe("Касания and Возврат are hidden on meditur.run.place only", () => {
  const open = (path: string, headers: Record<string, string>) => {
    const req = Object.assign(new NextRequest(`https://${headers.host}${path}`, { headers }), {
      nextauth: { token: {} },
    });
    const run = middleware as unknown as (r: typeof req, e: NextFetchEvent) => Response | undefined;
    return run(req, { waitUntil: jest.fn() } as unknown as NextFetchEvent);
  };

  const HIDDEN: Record<string, string>[] = [
    { host: "meditur.run.place" },
    { host: "www.meditur.run.place" },
    { host: "localhost:3000", "x-forwarded-host": "meditur.run.place" },
  ];

  it.each(HIDDEN)("redirects the pages and closes the API (%o)", (headers) => {
    for (const path of ["/dashboard/touches", "/dashboard/reactivation"]) {
      const res = open(path, headers);
      expect(res?.status).toBe(307);
      expect(res?.headers.get("location")).toMatch(/\/dashboard$/);
    }
    expect(open("/api/reactivation", headers)?.status).toBe(404);
    expect(open("/dashboard/leads", headers)).toBeUndefined();
  });

  it.each(["/dashboard/touches", "/dashboard/reactivation", "/api/reactivation"])(
    "leaves %s open on meditur.onrender.com",
    (path) => {
      expect(open(path, { host: "meditur.onrender.com" })).toBeUndefined();
    },
  );
});
