import { NextResponse } from "next/server";

import { sendWhatsAppText } from "@/lib/evolution";
import { createLogger, newRequestId } from "@/lib/logger";

export const dynamic = "force-dynamic";

const log = createLogger("whatsapp-test");

// Номер для проверки зашит на сервере намеренно: эндпоинт не принимает номер
// из запроса, иначе кнопка в настройках превратилась бы в «отправь что угодно
// кому угодно». Формат для Evolution — только цифры, без «+».
const TEST_PHONE = "992016960100"; // +992016960100

type FailureReason = "not-configured" | "not-on-whatsapp" | "failed";

// Наружу — только категория причины (как и в /api/settings/status: страница
// настроек не показывает технических деталей шлюза). Полный текст ошибки — в
// логах Render под тем же requestId, который возвращаем в ответе.
function classify(message: string): FailureReason {
  if (/не настроен/i.test(message)) return "not-configured";
  // Evolution отвечает 400 с телом { ... "exists": false ... }, если номера нет в WhatsApp.
  if (/"exists"\s*:\s*false/i.test(message)) return "not-on-whatsapp";
  return "failed";
}

// Проверка отправки из настроек: шлёт короткое сообщение на тестовый номер
// через тот же sendWhatsAppText, что и бот. В переписки CRM ничего не пишет.
// Доступ закрыт middleware (/api/* кроме вебхуков).
export async function POST() {
  const requestId = newRequestId();
  const logger = log.child(requestId);

  const sentAt = new Date().toLocaleString("ru-RU", { timeZone: "Asia/Dushanbe" });
  const text = `✅ Проверка связи: Meditour CRM успешно отправила это сообщение через WhatsApp.\n${sentAt}`;

  try {
    await sendWhatsAppText(TEST_PHONE, text, requestId);
    logger.info("тестовое сообщение отправлено");
    return NextResponse.json({ ok: true, requestId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = classify(message);
    logger.error("не удалось отправить тестовое сообщение", { reason, message });
    return NextResponse.json({ ok: false, reason, requestId });
  }
}
