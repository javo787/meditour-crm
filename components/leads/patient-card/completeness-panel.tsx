"use client";

import { useEffect, useState } from "react";
import { format } from "date-fns";
import { ru } from "date-fns/locale";
import { Check, CheckCircle2, ClipboardCheck, Copy, HelpCircle, RefreshCw, XCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  isReportStale,
  readinessLevel,
  type CompletenessLanguage,
  type CompletenessReport,
  type CompletenessStatus,
  type ReadinessLevel,
} from "@/lib/completeness";
import { cn } from "@/lib/utils";

/** Событие для соседних панелей (предупреждение у «Medical Opinion Request»). */
export const COMPLETENESS_EVENT = "completeness:updated";

const LANGUAGE_LABEL: Record<CompletenessLanguage, string> = {
  tg: "таджикский",
  ru: "русский",
  uz: "узбекский",
};

const STATUS_VIEW: Record<CompletenessStatus, { label: string; className: string; Icon: typeof CheckCircle2 }> = {
  have: { label: "Есть", className: "text-emerald-600", Icon: CheckCircle2 },
  unclear: { label: "Неясно", className: "text-amber-600", Icon: HelpCircle },
  missing: { label: "Нет", className: "text-destructive", Icon: XCircle },
};

const LEVEL_VIEW: Record<ReadinessLevel, { className: string; text: (report: CompletenessReport) => string }> = {
  ready: {
    className: "border-emerald-200 bg-emerald-50 text-emerald-800",
    text: () => "Готово к отправке врачам",
  },
  check: {
    className: "border-amber-200 bg-amber-50 text-amber-800",
    text: () => "Можно отправлять, но есть неясное",
  },
  incomplete: {
    className: "border-red-200 bg-red-50 text-red-800",
    text: (r) => `Не хватает обязательного: ${r.missingRequired.length}`,
  },
};

export function CompletenessPanel({
  leadId,
  initialReport,
  lastMessageAt,
}: {
  leadId: string;
  initialReport: CompletenessReport | null;
  lastMessageAt?: string;
}) {
  const [report, setReport] = useState(initialReport);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Время выводим после монтирования: часовой пояс сервера и браузера может различаться.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  async function handleCheck() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/completeness`, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.report) {
        setReport(data.report);
        window.dispatchEvent(new CustomEvent(COMPLETENESS_EVENT, { detail: data.report }));
      } else {
        setError(data?.error || "Не удалось проверить — попробуйте ещё раз");
      }
    } catch {
      setError("Не удалось проверить — проверьте соединение");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
    } catch {
      setError("Не удалось скопировать — выделите текст и скопируйте вручную");
    }
  }

  const level = report ? readinessLevel(report) : null;
  const stale = report ? isReportStale(report, lastMessageAt) : false;
  const questions = report?.patientQuestions.messages ?? [];

  return (
    <Card id="completeness" className="scroll-mt-16">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle className="flex items-center gap-2">
          <ClipboardCheck className="h-4 w-4" />
          Полнота информации
        </CardTitle>
        <Button variant="outline" size="sm" onClick={handleCheck} disabled={busy} className="gap-1.5">
          <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
          {busy ? "Проверяем…" : report ? "Проверить заново" : "Проверить"}
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        {!report ? (
          <p className="text-muted-foreground">
            Проверка покажет, чего ещё не хватает в деле, чтобы индийские врачи смогли дать заключение, и что стоит
            уточнить у пациента. Запускается сама, когда ИИ передаёт диалог координатору; её можно запустить и вручную.
          </p>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <span
                  className={cn("rounded-md border px-2.5 py-1 text-xs font-medium", level && LEVEL_VIEW[level].className)}
                >
                  {level && LEVEL_VIEW[level].text(report)}
                </span>
                <div className="flex min-w-[8rem] flex-1 items-center gap-2">
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={report.score}
                    aria-label="Полнота информации"
                    className="h-2 flex-1 overflow-hidden rounded-full bg-secondary"
                  >
                    <div className="h-full rounded-full bg-primary" style={{ width: `${report.score}%` }} />
                  </div>
                  <span className="w-10 text-right text-xs font-medium tabular-nums">{report.score}%</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {mounted && <>Проверено {format(new Date(report.generatedAt), "d MMM, HH:mm", { locale: ru })} · </>}
                по переписке ({report.basis.messages}) и документам ({report.basis.documentsRead})
              </p>
              {report.basis.documentsPending > 0 && (
                <p className="text-xs text-amber-700">
                  Документов в обработке: {report.basis.documentsPending}. Проверьте заново, когда они будут разобраны.
                </p>
              )}
              {(report.basis.photosUnread ?? 0) > 0 && (
                <p className="text-xs text-amber-700">
                  Фото из чата ещё не прочитаны: {report.basis.photosUnread}. Нажмите «Фото из переписки» в блоке
                  «Документы», дождитесь «готово» и проверьте заново.
                </p>
              )}
              {stale && (
                <p className="text-xs text-amber-700">
                  После проверки пациент написал снова — результат мог устареть. Нажмите «Проверить заново».
                </p>
              )}
            </div>

            <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
              {report.items.map((item) => {
                const view = STATUS_VIEW[item.status];
                return (
                  <li key={item.id} className="flex items-start gap-2.5 px-3 py-2">
                    <view.Icon className={cn("mt-0.5 h-4 w-4 shrink-0", view.className)} aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-medium">{item.label}</span>
                        <span className="sr-only">{view.label}</span>
                        {item.kind === "specific" && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            под этот диагноз
                          </span>
                        )}
                        {!item.required && (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            необязательно
                          </span>
                        )}
                      </p>
                      {item.note && <p className="mt-0.5 text-xs text-muted-foreground">{item.note}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>

            {questions.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium">
                    Что спросить у пациента{" "}
                    <span className="text-xs font-normal text-muted-foreground">
                      ({LANGUAGE_LABEL[report.patientQuestions.language]})
                    </span>
                  </p>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 px-2 text-xs"
                    onClick={() => handleCopy("all", questions.join("\n\n"))}
                  >
                    {copied === "all" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied === "all" ? "Скопировано" : "Копировать все"}
                  </Button>
                </div>
                <ul className="flex flex-col gap-2">
                  {questions.map((text, i) => (
                    <li
                      key={i}
                      className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary/30 px-3 py-2"
                    >
                      <span className="min-w-0 flex-1 break-words">{text}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 shrink-0"
                        aria-label="Копировать сообщение"
                        onClick={() => handleCopy(String(i), text)}
                      >
                        {copied === String(i) ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      </Button>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">
                  Это подсказка: прочитайте, поправьте при необходимости и отправьте сами в чате с пациентом.
                </p>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
