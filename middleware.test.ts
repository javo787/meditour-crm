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

describe("sections removed from the CRM", () => {
  const open = (path: string) => {
    const req = Object.assign(new NextRequest(`https://meditur.example${path}`), { nextauth: { token: {} } });
    const run = middleware as unknown as (r: typeof req, e: NextFetchEvent) => Response | undefined;
    return run(req, { waitUntil: jest.fn() } as unknown as NextFetchEvent);
  };

  it.each(["/dashboard/touches", "/dashboard/reactivation", "/dashboard/reactivation/x?a=1"])(
    "sends a direct visit to %s back to the funnel",
    (path) => {
      const res = open(path);
      expect(res?.status).toBe(307);
      expect(res?.headers.get("location")).toBe("https://meditur.example/dashboard");
    },
  );

  it("closes the Возврат API, so nothing can be generated or sent through it", () => {
    expect(open("/api/reactivation")?.status).toBe(404);
  });

  it.each(["/dashboard", "/dashboard/leads", "/api/leads"])("leaves %s alone", (path) => {
    expect(open(path)).toBeUndefined();
  });
});
