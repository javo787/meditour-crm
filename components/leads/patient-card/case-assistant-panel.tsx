"use client";

import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Check, Copy, FileText, Sparkles } from "lucide-react";
import { format } from "date-fns";
import { ru } from "date-fns/locale";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { COMPLETENESS_EVENT } from "@/components/leads/patient-card/completeness-panel";
import { DOCUMENTS_CHANGED_EVENT } from "@/lib/ui-events";
import { cn } from "@/lib/utils";
import type { CaseAssistantMessage } from "@/lib/types";

export function CaseAssistantPanel({
  leadId,
  initialMessages,
  initialMissing = [],
}: {
  leadId: string;
  initialMessages: CaseAssistantMessage[];
  /** Обязательные пункты, которых не хватает по последней проверке полноты (пусто — всё есть или проверки не было). */
  initialMissing?: string[];
}) {
  const [missing, setMissing] = useState(initialMissing);

  // Панель полноты сообщает, что проверка обновилась, — предупреждение остаётся актуальным без перезагрузки.
  useEffect(() => {
    function onUpdated(event: Event) {
      const report = (event as CustomEvent<{ missingRequired?: string[] }>).detail;
      setMissing(Array.isArray(report?.missingRequired) ? report.missingRequired : []);
    }
    window.addEventListener(COMPLETENESS_EVENT, onUpdated);
    return () => window.removeEventListener(COMPLETENESS_EVENT, onUpdated);
  }, []);

  const [messages, setMessages] = useState(initialMessages);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Фото из чата ещё читаются: это не ошибка, а просьба подождать, поэтому не красная.
  const [waitNotice, setWaitNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    setSendError(null);
    setWaitNotice(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/case-assistant`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await res.json().catch(() => null);
      if (data?.messages) {
        setMessages((prev) => [...prev, ...data.messages]);
      }
      if (res.ok) {
        setDraft("");
      } else if (data?.code === "documents-reading") {
        // Текст остаётся в поле: когда документы будут готовы, его можно отправить как есть.
        setWaitNotice(data.error);
        window.dispatchEvent(new CustomEvent(DOCUMENTS_CHANGED_EVENT));
      } else {
        setSendError(data?.error || "Не удалось сгенерировать документ");
      }
    } catch {
      setSendError("Не удалось отправить запрос — проверьте соединение");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1500);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileText className="h-4 w-4" />
          Medical Opinion Request
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {missing.length > 0 && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <p>
              По проверке полноты не хватает: {missing.join("; ")}. Запрос можно сформировать, но врачи могут задать
              уточняющие вопросы. <a href="#completeness" className="font-medium underline">К проверке</a>
            </p>
          </div>
        )}
        {messages.length === 0 ? (
          <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
            Уже вижу переписку с пациентом в WhatsApp — учту текст и голосовые, а
            фото сначала прочитаю в «Документах» (один раз) и возьму оттуда
            готовый перевод. Если нужно что-то ещё (документы,
            которых не было в чате), вставьте их текст сюда сами. Если в
            готовом запросе что-то не так, напишите здесь, что поправить, и
            пришлю новую версию.
          </p>
        ) : (
          <ScrollArea className="thin-scrollbar h-96 rounded-md border border-border bg-secondary/30 p-3">
            <div className="flex flex-col gap-3">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={cn(
                    "flex flex-col gap-1",
                    m.role === "user" ? "items-end" : "items-start"
                  )}
                >
                  <div
                    className={cn(
                      "max-w-[95%] whitespace-pre-wrap break-words rounded-lg px-3 py-2 text-xs",
                      m.role === "user"
                        ? "bg-primary text-primary-foreground"
                        : "bg-card font-mono"
                    )}
                  >
                    {m.text}
                  </div>
                  <span className="flex items-center gap-2 px-1 text-[11px] text-muted-foreground">
                    {m.role === "assistant" && (
                      <button
                        type="button"
                        onClick={() => handleCopy(m.id, m.text)}
                        className="flex items-center gap-1 hover:text-foreground"
                      >
                        {copiedId === m.id ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedId === m.id ? "Скопировано" : "Скопировать"}
                      </button>
                    )}
                    {format(new Date(m.at), "d MMM, HH:mm", { locale: ru })}
                  </span>
                </div>
              ))}
              {busy && (
                <div className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
                  <Sparkles className="h-3 w-3 animate-pulse" />
                  Формируем документ…
                </div>
              )}
            </div>
          </ScrollArea>
        )}
        <form onSubmit={handleSend} className="flex items-end gap-2">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Вставьте документы или уточнение…"
            className="min-h-[44px] flex-1 resize-none text-xs"
            rows={3}
          />
          <Button type="submit" size="icon" disabled={busy || !draft.trim()}>
            <Sparkles className="h-4 w-4" />
          </Button>
        </form>
        {waitNotice && (
          <p role="status" className="text-xs text-amber-700">
            {waitNotice}
          </p>
        )}
        {sendError && <p className="text-xs text-destructive">{sendError}</p>}
      </CardContent>
    </Card>
  );
}
