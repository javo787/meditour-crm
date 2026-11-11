import { testApiHandler } from "next-test-api-route-handler";

import { sendWhatsAppText } from "@/lib/evolution";
import { POST } from "../route";

jest.mock("@/lib/evolution", () => ({ sendWhatsAppText: jest.fn() }));
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn().mockReturnThis(),
  }),
  newRequestId: () => "req-test",
}));

const sendMock = sendWhatsAppText as jest.Mock;

async function post() {
  const out = { status: 0, body: null as Record<string, unknown> | null };
  await testApiHandler({
    appHandler: { POST },
    url: "/api/settings/whatsapp-test",
    test: async ({ fetch }) => {
      const res = await fetch({ method: "POST" });
      out.status = res.status;
      out.body = (await res.json()) as Record<string, unknown>;
    },
  });
  return out;
}

beforeEach(() => {
  sendMock.mockReset();
});

describe("POST /api/settings/whatsapp-test", () => {
  it("отправляет сообщение на зашитый номер (только цифры) и отвечает ok", async () => {
    sendMock.mockResolvedValue(undefined);

    const { status, body } = await post();

    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, requestId: "req-test" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [number, text, requestId] = sendMock.mock.calls[0];
    expect(number).toBe("992016960100");
    expect(text).toContain("Проверка связи");
    expect(requestId).toBe("req-test");
  });

  it("не принимает номер из запроса — номер всегда серверный", async () => {
    sendMock.mockResolvedValue(undefined);

    await testApiHandler({
      appHandler: { POST },
      url: "/api/settings/whatsapp-test",
      test: async ({ fetch }) => {
        await fetch({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ number: "79990000000", phone: "79990000000" }),
        });
      },
    });

    expect(sendMock.mock.calls[0][0]).toBe("992016960100");
  });

  it("not-configured, если Evolution не настроен", async () => {
    sendMock.mockRejectedValue(new Error("Evolution API не настроен — заполните EVOLUTION_API_URL"));

    const { status, body } = await post();

    expect(status).toBe(200);
    expect(body).toEqual({ ok: false, reason: "not-configured", requestId: "req-test" });
  });

  it("not-on-whatsapp, если Evolution ответил exists:false", async () => {
    sendMock.mockRejectedValue(
      new Error('Evolution API sendText вернул 400: {"response":{"message":[{"jid":"992016960100@s.whatsapp.net","exists":false}]}}')
    );

    const { body } = await post();

    expect(body).toEqual({ ok: false, reason: "not-on-whatsapp", requestId: "req-test" });
  });

  it("failed для прочих ошибок и не раскрывает текст ошибки наружу", async () => {
    sendMock.mockRejectedValue(new Error("Evolution API sendText вернул 500: Connection Closed"));

    const { body } = await post();

    expect(body).toEqual({ ok: false, reason: "failed", requestId: "req-test" });
    expect(JSON.stringify(body)).not.toContain("Connection Closed");
  });
});
