import { inferLevel, MASK, MAX_LINE_LENGTH, NAME_MASK, redactLine } from "./redact";

const ENV_NAMES = ["EVOLUTION_API_KEY", "GEMINI_API_KEY", "MONGODB_URI", "LOGS_PASSWORD", "LOG_INGEST_SECRET"];
const SAVED = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (SAVED[name] === undefined) delete process.env[name];
    else process.env[name] = SAVED[name];
  }
});

describe("redactLine: секреты", () => {
  it("скрывает значения секретов из окружения везде, где они встретились", () => {
    process.env.EVOLUTION_API_KEY = "ABCDEF1234567890";
    process.env.LOG_INGEST_SECRET = "ingest-secret-0123456789";
    const out = redactLine("ключ ABCDEF1234567890 и ещё раз ABCDEF1234567890; ingest-secret-0123456789");
    expect(out).toBe(`ключ ${MASK} и ещё раз ${MASK}; ${MASK}`);
  });

  it("не трогает короткие значения: «abc» в окружении не должно портить обычный текст", () => {
    process.env.EVOLUTION_API_KEY = "abc";
    expect(redactLine("abc def")).toBe("abc def");
  });

  it("скрывает apikey и токены в JSON, оставляя остальное", () => {
    const out = redactLine('{"event":"messages.upsert","apikey":"B6D711FCDE4D4FD5936544120E713976","token":"zzz"}');
    expect(out).toBe(`{"event":"messages.upsert","apikey":"${MASK}","token":"${MASK}"}`);
  });

  it("скрывает пары ключ=значение и ключ: значение", () => {
    expect(redactLine("apikey=abc123 password: hunter2 secret = 's3cr3t'")).toBe(
      `apikey=${MASK} password: ${MASK} secret = '${MASK}'`,
    );
  });

  it("не принимает за секреты похожие имена полей", () => {
    const line = '{"hasApikey":true,"apikeyConfigured":true,"totalTokenCount":12,"max_tokens":5,"tokens":9}';
    expect(redactLine(line)).toBe(line);
  });

  it("не ломает объект key из сообщения WhatsApp", () => {
    const line = '{"key":{"remoteJid":"x@g.us","fromMe":false}}';
    expect(redactLine(line)).toBe(line);
  });

  it("скрывает Bearer и заголовки целиком", () => {
    expect(redactLine("curl -H 'Bearer abcdefgh12345678'")).not.toContain("abcdefgh12345678");
    expect(redactLine("Authorization: Bearer abcdefgh12345678")).toBe(`Authorization: ${MASK}`);
    expect(redactLine("Cookie: a=b; c=d")).toBe(`Cookie: ${MASK}`);
    expect(redactLine('{"cookie":"a=b; c=d","x":1}')).toBe(`{"cookie":"${MASK}","x":1}`);
  });

  it("скрывает пароль в адресе подключения", () => {
    const out = redactLine("connect mongodb+srv://admin:pa55w0rd@cluster0.abc.mongodb.net/meditur failed");
    expect(out).toBe(`connect mongodb+srv://${MASK}@cluster0.abc.mongodb.net/meditur failed`);
  });

  // Выдуманные «ключи» собираются из частей: целиком в исходнике они похожи на настоящие, и автопроверка
  // репозитория на утечки секретов могла бы принять их за утёкшие.
  const fake = {
    google: ["AIza", "SyA-abcdefghijklmnopqrstuvwxyz12345"].join(""),
    telegram: ["123456789", ":", "AAEhBOweik6ad6PsVMRxjIK2l4tOexample1234"].join(""),
    github: ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"].join(""),
    githubFine: ["github", "_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz0123456789"].join(""),
    anthropic: ["sk-", "ant-abcdefghijklmnopqrstuvwxyz"].join(""),
  };

  it("скрывает секреты в параметрах адреса", () => {
    const out = redactLine(`GET https://api.example/v1?key=${fake.google}&alt=json&token=t0k`);
    expect(out).toBe(`GET https://api.example/v1?key=${MASK}&alt=json&token=${MASK}`);
  });

  it("узнаёт токены известных форматов без подсказки в имени поля", () => {
    const telegram = `https://api.telegram.org/bot${fake.telegram}/sendMessage`;
    expect(redactLine(telegram)).toBe(`https://api.telegram.org/bot${MASK}/sendMessage`);
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";
    expect(redactLine(`session ${jwt} ok`)).toBe(`session ${MASK} ok`);
    expect(redactLine(`key ${fake.google} end`)).toBe(`key ${MASK} end`);
    expect(redactLine(fake.github)).toBe(MASK);
    expect(redactLine(fake.githubFine)).toBe(MASK);
    expect(redactLine(fake.anthropic)).toBe(MASK);
  });
});

describe("redactLine: телефоны и имена", () => {
  it("оставляет код страны и последние 4 цифры", () => {
    expect(redactLine("remoteJid: 992123456789@s.whatsapp.net")).toBe("remoteJid: 992•••••6789@s.whatsapp.net");
    expect(redactLine("позвонил +992123456789 вчера")).toBe("позвонил +992•••••6789 вчера");
    expect(redactLine('{"phone":"992123456789","x":1}')).toBe('{"phone":"992•••••6789","x":1}');
    expect(redactLine("jid 123456789012345@lid")).toBe("jid 123••••••••2345@lid");
  });

  it("не принимает за телефон время, идентификаторы и числа", () => {
    const line =
      "[2026-11-30T10:00:00.123Z] ts=1764489600000 id=507f1f77bcf86cd799439011 wa=3EB0C767D0D5B3E5F3E5 ms=1500 leadId=abc";
    expect(redactLine(line)).toBe(line);
  });

  it("скрывает имя из WhatsApp", () => {
    expect(redactLine('{"pushName":"Иван Иванов","phone":"992123456789"}')).toBe(
      `{"pushName":"${NAME_MASK}","phone":"992•••••6789"}`,
    );
    expect(redactLine("pushName: Иван")).toBe(`pushName: ${NAME_MASK}`);
  });
});

describe("redactLine: общие свойства", () => {
  const COMPOSITE = [
    "Authorization: Bearer abcdefgh12345678",
    'body {"apikey":"B6D711FCDE4D4FD5936544120E713976","pushName":"Иван","remoteJid":"992123456789@s.whatsapp.net"}',
    "uri mongodb+srv://u:p@h/x?token=zzz&a=1 phone=+992123456789 password: pass1234",
  ].join("\n");

  it("повторный проход ничего не меняет (идемпотентность)", () => {
    const once = redactLine(COMPOSITE);
    expect(redactLine(once)).toBe(once);
    // и на уже скрытых значениях без кавычек
    for (const sample of [`token: ${MASK}`, `pushName: ${NAME_MASK}`, `Bearer ${MASK}`, `x=${MASK}`]) {
      expect(redactLine(sample)).toBe(sample);
    }
  });

  it("убирает ANSI-цвета и управляющие символы, оставляя переносы строк и табуляцию", () => {
    expect(redactLine("\u001b[32m[Evolution API]\u001b[39m ok\u0007\r\nвторая\tстрока")).toBe(
      "[Evolution API] ok\nвторая\tстрока",
    );
  });

  it("обрезает длинные строки и не зависает на огромных", () => {
    const out = redactLine("x".repeat(MAX_LINE_LENGTH + 500));
    expect(out).toHaveLength(MAX_LINE_LENGTH + 1);
    expect(out.endsWith("…")).toBe(true);

    const started = Date.now();
    redactLine("a=".repeat(2_000_000) + "token: " + "9".repeat(2_000_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("не бросает на нестроковых данных", () => {
    expect(redactLine(undefined)).toBe("");
    expect(redactLine(null)).toBe("");
    expect(redactLine(42)).toBe("42");
    expect(redactLine({})).toBe("[object Object]");
  });
});

describe("inferLevel", () => {
  it("читает числовой уровень pino", () => {
    expect(inferLevel('{"level":60,"msg":"x"}')).toBe("error");
    expect(inferLevel('{"level":50,"msg":"x"}')).toBe("error");
    expect(inferLevel('{"level":40}')).toBe("warn");
    expect(inferLevel('{"level":30}')).toBe("info");
    expect(inferLevel('{"level":20}')).toBe("debug");
    expect(inferLevel('{"level":"warn"}')).toBe("warn");
  });

  it("читает метки Evolution и нашего логгера", () => {
    expect(inferLevel("[Evolution API] v2.3.7 12  - 11/30/2026, 10:00:00 AM     ERROR [Chat] boom")).toBe("error");
    expect(inferLevel("[2026-11-30T10:00:00.000Z] [webhook] [abc123] [WARN] 3. проверка apikey")).toBe("warn");
    expect(inferLevel("... DEBUG [Store] saved")).toBe("debug");
    expect(inferLevel("... VERBOSE [Store] saved")).toBe("debug");
    expect(inferLevel("... LOG [Store] saved")).toBe("info");
  });

  it("слово error в нижнем регистре внутри текста уровня не задаёт", () => {
    expect(inferLevel("получено сообщение про error в тексте")).toBe("info");
  });

  it("битый JSON разбирает как обычный текст", () => {
    expect(inferLevel('{"level": 50, oops ERROR')).toBe("error");
  });
});
