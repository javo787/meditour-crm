// Next.js вызывает register() один раз при старте сервера (см. experimental.instrumentationHook
// в next.config.js). Здесь включается запись вывода приложения в раздел «Журналы».
//
// Условие именно в такой форме (положительное, с импортом внутри): так сборка вырезает ветку из
// Edge-пакета. С ранним `return` webpack всё равно разбирал бы импорт и падал на модулях Node
// (net, crypto…) из драйвера базы.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installConsoleCapture } = await import("@/lib/ops-logs/capture");
    installConsoleCapture();
  }
}
