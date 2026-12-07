"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, Send, User } from "lucide-react";
import { format } from "date-fns";
import { ru } from "date-fns/locale";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { VoiceTranscript } from "./voice-transcript";
import type { ChatMessage } from "@/lib/types";

export function ChatPanel({
  leadId,
  initialMessages,
  initialAiPaused,
}: {
  leadId: string;
  initialMessages: ChatMessage[];
  initialAiPaused: boolean;
}) {
  const [messages, setMessages] = useState(initialMessages);
  const [aiPaused, setAiPaused] = useState(initialAiPaused);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  // Переписка открывается на последнем сообщении и остаётся «прижатой» к низу, пока координатор сам не
  // прокрутил вверх. Вкладка может быть скрыта: когда она показывается, высота меняется с 0, и мы снова прижимаемся к низу.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  useEffect(() => {
    const viewport = scrollRef.current?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]");
    if (!viewport) return;
    const toBottom = () => {
      if (stickToBottom.current) viewport.scrollTop = viewport.scrollHeight;
    };
    const onScroll = () => {
      stickToBottom.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80;
    };
    toBottom();
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(toBottom) : null;
    observer?.observe(viewport);
    if (viewport.firstElementChild) observer?.observe(viewport.firstElementChild);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [messages.length]);

  async function toggleAi() {
    const next = !aiPaused;
    setAiPaused(next);
    try {
      const res = await fetch(`/api/leads/${leadId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aiPaused: next }),
      });
      if (res.ok) {
        const msgRes = await fetch(`/api/leads/${leadId}/messages`);
        if (msgRes.ok) {
          const data = await msgRes.json();
          setMessages(data.messages);
        }
      }
    } catch {
      setAiPaused(!next);
    }
  }

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    setSendError(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.message) {
        stickToBottom.current = true;
        setMessages((prev) => [...prev, data.message]);
        setDraft("");
      } else {
        setSendError(data?.error || "Не удалось отправить сообщение");
      }
    } catch {
      setSendError("Не удалось отправить сообщение — проверьте соединение");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="flex flex-1 flex-col">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>Переписка</CardTitle>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden
              className={cn("h-1.5 w-1.5 rounded-full", aiPaused ? "bg-amber-500" : "bg-emerald-500")}
            />
            {aiPaused ? "ИИ на паузе: отвечает координатор" : "ИИ ведёт диалог"}
          </p>
        </div>
        <Button
          type="button"
          variant={aiPaused ? "outline" : "secondary"}
          size="sm"
          onClick={toggleAi}
          className="gap-1.5"
        >
          <Bot className="h-3.5 w-3.5" />
          {aiPaused ? "Возобновить ИИ" : "Остановить ИИ"}
        </Button>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3">
        <ScrollArea
          ref={scrollRef}
          className="thin-scrollbar h-[calc(100dvh-26.5rem)] min-h-[18rem] rounded-md border border-border bg-secondary/30 p-3"
        >
          <div className="flex flex-col gap-2.5">
            {messages.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground">Сообщений пока нет</p>
            )}
            {messages.map((m) => {
              const hasPlaceholderCaption = m.text.startsWith("📎") || m.text.startsWith("🎤");
              return (
                <div
                  key={m.id}
                  className={cn(
                    "flex flex-col gap-0.5",
                    m.from === "patient" ? "items-start" : "items-end"
                  )}
                >
                  <div
                    className={cn(
                      "max-w-[85%] rounded-lg px-3 py-2 text-sm",
                      m.from === "patient" && "bg-card",
                      m.from === "ai" && "bg-primary/10",
                      m.from === "coordinator" && "bg-primary text-primary-foreground"
                    )}
                  >
                    {m.media?.kind === "image" && (
                      // eslint-disable-next-line @next/next/no-img-element -- фото пациента произвольного размера во внутренней панели координатора, next/image тут не даёт выгоды
                      <img
                        src={`/api/leads/${leadId}/media/${m.id}`}
                        alt="Фото от пациента"
                        className="mb-1.5 max-h-64 w-full rounded-md object-contain"
                      />
                    )}
                    {m.media?.kind === "audio" && (
                      <audio
                        controls
                        className="mb-1.5 h-9 max-w-full"
                        src={`/api/leads/${leadId}/media/${m.id}`}
                      />
                    )}
                    <VoiceTranscript
                      leadId={leadId}
                      message={m}
                      onUpdated={(updatedM) => {
                        setMessages((prev) => prev.map((msg) => msg.id === updatedM.id ? updatedM : msg));
                      }}
                    />
                    {!(m.media && hasPlaceholderCaption) && m.text}
                  </div>
                  <span className="flex items-center gap-1 px-1 text-[11px] text-muted-foreground">
                    {m.from === "ai" && <Bot className="h-3 w-3" />}
                    {m.from === "coordinator" && <User className="h-3 w-3" />}
                    {format(new Date(m.at), "d MMM, HH:mm", { locale: ru })}
                    {m.deliveryFailed && (
                      <span className="font-medium text-destructive">· не доставлено</span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </ScrollArea>
        <form onSubmit={handleSend} className="flex items-end gap-2">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={aiPaused ? "Сообщение от координатора…" : "ИИ ведёт диалог — можно вмешаться…"}
            className="min-h-[44px] flex-1 resize-none"
            rows={1}
          />
          <Button type="submit" size="icon" disabled={busy || !draft.trim()}>
            <Send className="h-4 w-4" />
          </Button>
        </form>
        {sendError && <p className="text-xs text-destructive">{sendError}</p>}
      </CardContent>
    </Card>
  );
}
