import {
  ACCESS_TTL_SEC,
  BLOCK_WINDOW_MS,
  clientKey,
  FailureLimiter,
  getAccessConfig,
  isAccessTokenValid,
  issueAccessToken,
  sameSecret,
} from "./access";

const GOOD_ENV = {
  LOGS_PASSWORD: "correct-horse-battery",
  DEMO_COORDINATOR_PASSWORD: "login-password-1",
  NEXTAUTH_SECRET: "nextauth-secret-for-tests",
} as unknown as NodeJS.ProcessEnv;

function openConfig(env: NodeJS.ProcessEnv = GOOD_ENV) {
  const config = getAccessConfig(env);
  if (!config.ok) throw new Error(`config refused: ${config.reason}`);
  return config;
}

describe("getAccessConfig", () => {
  it("открывает раздел при безопасной настройке", () => {
    expect(getAccessConfig(GOOD_ENV).ok).toBe(true);
  });

  it("закрыт, пока пароль не задан", () => {
    expect(getAccessConfig({ ...GOOD_ENV, LOGS_PASSWORD: "" })).toEqual({ ok: false, reason: "missing" });
    expect(getAccessConfig({ ...GOOD_ENV, LOGS_PASSWORD: undefined })).toEqual({ ok: false, reason: "missing" });
  });

  it("закрыт при слишком коротком пароле", () => {
    expect(getAccessConfig({ ...GOOD_ENV, LOGS_PASSWORD: "123456789" })).toEqual({ ok: false, reason: "short" });
  });

  it("закрыт, если пароль совпадает с паролем входа: второй замок тогда ничего не защищает", () => {
    expect(getAccessConfig({ ...GOOD_ENV, LOGS_PASSWORD: "login-password-1" })).toEqual({ ok: false, reason: "same" });
  });

  it("закрыт без ключа подписи сессий", () => {
    expect(getAccessConfig({ ...GOOD_ENV, NEXTAUTH_SECRET: "" })).toEqual({ ok: false, reason: "secret" });
  });
});

describe("sameSecret", () => {
  it("сравнивает значения разной длины без ошибок", () => {
    expect(sameSecret("a", "a")).toBe(true);
    expect(sameSecret("a", "ab")).toBe(false);
    expect(sameSecret("", "x")).toBe(false);
  });
});

describe("токен доступа", () => {
  const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("принимается до истечения часа и не позже", () => {
    const config = openConfig();
    const token = issueAccessToken(config, NOW);
    expect(isAccessTokenValid(token, config, NOW)).toBe(true);
    expect(isAccessTokenValid(token, config, NOW + (ACCESS_TTL_SEC - 1) * 1000)).toBe(true);
    expect(isAccessTokenValid(token, config, NOW + ACCESS_TTL_SEC * 1000)).toBe(false);
  });

  it("не принимается при любой правке", () => {
    const config = openConfig();
    const token = issueAccessToken(config, NOW);
    const [v, exp, nonce, sig] = token.split(".");
    const forged = [
      `${v}.${Number(exp) + 3600}.${nonce}.${sig}`, // продлили срок
      `${v}.${exp}.${"0".repeat(16)}.${sig}`, // подменили случайную часть
      `${v}.${exp}.${nonce}.${"0".repeat(64)}`, // подпись не та
      `${v}.${exp}.${nonce}.${sig.slice(0, 63)}`, // обрезанная подпись
      `v2.${exp}.${nonce}.${sig}`,
      `${exp}.${nonce}.${sig}`,
      "",
      "...",
    ];
    for (const bad of forged) expect(isAccessTokenValid(bad, config, NOW)).toBe(false);
    expect(isAccessTokenValid(undefined, config, NOW)).toBe(false);
  });

  it("не принимает токен с датой далеко в будущем, даже с верной подписью", () => {
    const config = openConfig();
    const farFuture = issueAccessToken(config, NOW + 10 * 3600 * 1000);
    expect(isAccessTokenValid(farFuture, config, NOW)).toBe(false);
  });

  it("смена пароля раздела сразу отзывает выданные доступы", () => {
    const token = issueAccessToken(openConfig(), NOW);
    const rotated = openConfig({ ...GOOD_ENV, LOGS_PASSWORD: "another-long-password" });
    expect(isAccessTokenValid(token, rotated, NOW)).toBe(false);
  });

  it("смена ключа подписи сессий тоже отзывает доступы", () => {
    const token = issueAccessToken(openConfig(), NOW);
    const rotated = openConfig({ ...GOOD_ENV, NEXTAUTH_SECRET: "other-secret" });
    expect(isAccessTokenValid(token, rotated, NOW)).toBe(false);
  });

  it("каждый раз выдаётся новый токен", () => {
    const config = openConfig();
    expect(issueAccessToken(config, NOW)).not.toBe(issueAccessToken(config, NOW));
  });
});

describe("FailureLimiter", () => {
  const T = 1_000_000;

  it("блокирует клиента после лимита неудач и снимает блок по окну", () => {
    const limiter = new FailureLimiter(3, 100, BLOCK_WINDOW_MS);
    for (let i = 0; i < 2; i++) limiter.fail("a", T);
    expect(limiter.check("a", T).allowed).toBe(true);
    limiter.fail("a", T);
    const blocked = limiter.check("a", T + 1000);
    expect(blocked).toEqual({ allowed: false, retryAfterSec: BLOCK_WINDOW_MS / 1000 - 1 });
    expect(limiter.check("b", T).allowed).toBe(true); // другой клиент не задет
    expect(limiter.check("a", T + BLOCK_WINDOW_MS).allowed).toBe(true);
  });

  it("общий потолок действует на всех, даже на «новых» клиентов", () => {
    const limiter = new FailureLimiter(5, 4, BLOCK_WINDOW_MS);
    for (let i = 0; i < 4; i++) limiter.fail(`client-${i}`, T);
    expect(limiter.check("someone-new", T).allowed).toBe(false);
    expect(limiter.check("someone-new", T + BLOCK_WINDOW_MS + 1).allowed).toBe(true);
  });

  it("успех сбрасывает счётчик клиента, но не общий", () => {
    const limiter = new FailureLimiter(2, 3, BLOCK_WINDOW_MS);
    limiter.fail("a", T);
    limiter.fail("a", T);
    expect(limiter.check("a", T).allowed).toBe(false);
    limiter.succeed("a");
    expect(limiter.check("a", T).allowed).toBe(true);
    limiter.fail("b", T); // третья неудача за окно — общий потолок
    expect(limiter.check("a", T).allowed).toBe(false);
  });

  it("не разрастается от потока разных адресов", () => {
    const limiter = new FailureLimiter(5, 1_000_000, BLOCK_WINDOW_MS);
    for (let i = 0; i < 5000; i++) limiter.fail(`ip-${i}`, T);
    // @ts-expect-error — проверяем внутренний размер таблицы
    expect(limiter.clients.size).toBeLessThanOrEqual(1000);
  });
});

describe("clientKey", () => {
  it("берёт последний адрес из X-Forwarded-For — первые можно подставить в запросе", () => {
    expect(clientKey(new Headers({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 3.3.3.3" }))).toBe("3.3.3.3");
    expect(clientKey(new Headers({ "x-forwarded-for": "9.9.9.9" }))).toBe("9.9.9.9");
  });

  it("запасные варианты", () => {
    expect(clientKey(new Headers({ "x-real-ip": "4.4.4.4" }))).toBe("4.4.4.4");
    expect(clientKey(new Headers())).toBe("unknown");
  });
});
