"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { endOfDay, format } from "date-fns";
import { ru } from "date-fns/locale";
import { AlertTriangle, Check, ChevronDown, ChevronUp, ClipboardPen, MessageCircleQuestion, Phone, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { LANGUAGE_NAMES, type CallBrief } from "@/lib/call-brief";
import {
  CALL_OBJECTIONS,
  CALL_OUTCOMES,
  callPurposeLabel,
  canStartCall,
  objectionLabel,
  outcomeLabel,
  suggestNextStep,
} from "@/lib/call-plan";
import { NEXT_TOUCH_PRESETS, describeRelativeDay, pluralizeRu, presetDate, toNextTouchIso } from "@/lib/next-touch";
import { isActiveLead } from "@/lib/touches";
import type { CallLog, CallOutcome, CallPlan, Stage } from "@/lib/types";
import { cn } from "@/lib/utils";

const HISTORY_VISIBLE = 5;

/** Быстрые сроки следующего звонка (без «Сегодня»: итог записывают после звонка). */
const NEXT_CALL_PRESETS = NEXT_TOUCH_PRESETS.filter((p) => p.days > 0);

type NextPick = "recommended" | "date" | number;

interface SavedNotice {
  outcome: CallOutcome;
  closed: boolean;
  note?: string;
  hint?: string;
  nextTouch?: string;
}

function inDays(days: number): string {
  if (days === 0) return "сегодня";
  if (days === 1) return "завтра";
  return `через ${days} ${pluralizeRu(days, "день", "дня", "дней")}`;
}

function errorText(data: unknown, fallback: string): string {
  const error = (data as { error?: unknown } | null)?.error;
  return typeof error === "string" && error ? error : fallback;
}

export function CallPanel({
  leadId,
  stage: initialStage,
  noResponse: initialNoResponse,
  initialPlan,
  initialNextTouch,
  initialBrief,
  initialLogs,
}: {
  leadId: string;
  stage: Stage;
  noResponse?: boolean;
  initialPlan: CallPlan | null;
  initialNextTouch: string;
  initialBrief: CallBrief | null;
  initialLogs: CallLog[];
}) {
  const router = useRouter();
  const [stage, setStage] = useState(initialStage);
  const [noResponse, setNoResponse] = useState(Boolean(initialNoResponse));
  const [plan, setPlan] = useState(initialPlan);
  const [nextTouch, setNextTouch] = useState(initialNextTouch);
  const [brief, setBrief] = useState(initialBrief);
  const [logs, setLogs] = useState(initialLogs);

  const [briefOpen, setBriefOpen] = useState<boolean | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNote, setAiNote] = useState<string | null>(null);

  const [outcome, setOutcome] = useState<CallOutcome | null>(null);
  const [summary, setSummary] = useState("");
  const [objections, setObjections] = useState<string[]>([]);
  const [pick, setPick] = useState<NextPick>("recommended");
  const [customDate, setCustomDate] = useState("");
  const [declinedReason, setDeclinedReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedNotice | null>(null);
  const [historyAll, setHistoryAll] = useState(false);
  // Форма итога раскрыта, когда звонить пора; раньше срока она свёрнута в одну кнопку и не растягивает карточку.
  const [formOpen, setFormOpen] = useState<boolean | null>(null);

  // «Сегодня» и даты считаем после монтирования: часовой пояс сервера и браузера может различаться.
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => setNow(new Date()), []);

  // Дату и этап могут менять соседние панели (router.refresh() приносит новые значения).
  useEffect(() => setNextTouch(initialNextTouch), [initialNextTouch]);
  useEffect(() => setStage(initialStage), [initialStage]);
  useEffect(() => setNoResponse(Boolean(initialNoResponse)), [initialNoResponse]);

  const active = isActiveLead({ stage, noResponse });
  const due = Boolean(now && plan && active && new Date(nextTouch).getTime() <= endOfDay(now).getTime());

  // Автозапрос к ИИ на карточку не больше одного; ручной запрос тоже считается: если ИИ недоступен,
  // базовая тема не должна вызывать ещё один запрос и тратить бесплатный лимит.
  const autoTried = useRef(false);

  async function requestBrief(force: boolean) {
    autoTried.current = true;
    setAiBusy(true);
    setAiNote(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/call/brief`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.brief) {
        setBrief(data.brief);
        // Тихо остаёмся на базовой теме, если ИИ недоступен; сообщаем только когда координатор сам просил обновить.
        if (data.aiAvailable === false && force) {
          setAiNote("Подсказка ИИ сейчас недоступна, показана базовая тема. Попробуйте позже.");
        }
      } else if (force) {
        setAiNote(errorText(data, "Не удалось обновить тему, попробуйте позже"));
      }
    } catch {
      if (force) setAiNote("Не удалось обновить тему, проверьте соединение");
    } finally {
      setAiBusy(false);
    }
  }

  // Когда звонить пора, а тема ещё базовая, один раз просим ИИ дополнить её данными из переписки.
  useEffect(() => {
    if (autoTried.current || !due || !plan || brief?.source !== "base") return;
    void requestBrief(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [due, plan, brief]);

  /** Подтянуть актуальный план, тему и журнал (после записи итога или при расхождении). */
  async function reload() {
    try {
      const res = await fetch(`/api/leads/${leadId}/call`);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) return;
      setPlan(data.plan ?? null);
      if (typeof data.nextTouch === "string") setNextTouch(data.nextTouch);
      setBrief(data.brief ?? null);
      if (Array.isArray(data.logs)) setLogs(data.logs);
    } catch {
      /* карточка останется как есть; страница обновится при следующем открытии */
    }
  }

  function resetForm() {
    setOutcome(null);
    setSummary("");
    setObjections([]);
    setPick("recommended");
    setCustomDate("");
    setDeclinedReason("");
  }

  function toggleObjection(id: string) {
    setObjections((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  }

  async function handleSubmit() {
    if (!outcome || saving) return;
    setError(null);

    let chosenTouch: string | undefined;
    if (outcome !== "declined") {
      if (pick === "date") {
        if (!customDate) {
          setError("Выберите дату следующего звонка");
          return;
        }
        chosenTouch = toNextTouchIso(new Date(`${customDate}T00:00:00`));
      } else if (typeof pick === "number") {
        chosenTouch = toNextTouchIso(presetDate(pick));
      }
    }

    setSaving(true);
    try {
      const res = await fetch(`/api/leads/${leadId}/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outcome,
          summary: summary.trim() || undefined,
          objections,
          ...(chosenTouch ? { nextTouch: chosenTouch } : {}),
          ...(outcome === "declined" && declinedReason.trim() ? { declinedReason: declinedReason.trim() } : {}),
          ...(plan ? { planCreatedAt: plan.createdAt } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Не удалось записать итог, попробуйте ещё раз"));
        // Итог этого звонка уже записан в другой вкладке: подтягиваем свежее состояние.
        if (res.status === 409) void reload();
        return;
      }

      setSaved({
        outcome,
        closed: !data.plan,
        note: data.next?.note || undefined,
        hint: data.next?.hint || undefined,
        nextTouch: data.plan ? data.nextTouch : undefined,
      });
      if (data.entry) setLogs((list) => [data.entry as CallLog, ...list]);
      setPlan(data.plan ?? null);
      if (typeof data.stage === "string") setStage(data.stage as Stage);
      // Назначенное касание возвращает лид в работу (то же делает сервер).
      setNoResponse(false);
      if (typeof data.nextTouch === "string") setNextTouch(data.nextTouch);
      resetForm();
      setFormOpen(false);
      // Тема для нового плана строится на сервере (с учётом только что записанного итога).
      if (data.plan) void reload();
      else setBrief(null);
      router.refresh();
    } catch {
      setError("Не удалось записать итог, проверьте соединение");
    } finally {
      setSaving(false);
    }
  }

  async function handleStart(days: 0 | 1) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/call`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(days === 0 ? {} : { nextTouch: toNextTouchIso(presetDate(days)) }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(errorText(data, "Не удалось запланировать звонок"));
        return;
      }
      setSaved(null);
      setNoResponse(false);
      setPlan(data.plan ?? null);
      if (typeof data.nextTouch === "string") setNextTouch(data.nextTouch);
      void reload();
      router.refresh();
    } catch {
      setError("Не удалось запланировать звонок, проверьте соединение");
    } finally {
      setSaving(false);
    }
  }

  const startable = canStartCall({ stage, callPlan: plan ?? undefined, noResponse });
  if (!plan && logs.length === 0 && !startable && !saved) return null;

  const step = outcome ? suggestNextStep(outcome, plan?.attempt ?? 1) : null;
  const showBrief = Boolean(plan && brief);
  const briefExpanded = briefOpen ?? due;
  const formExpanded = formOpen ?? due;
  const visibleLogs = historyAll ? logs : logs.slice(0, HISTORY_VISIBLE);

  return (
    <Card id="call" className="scroll-mt-16">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle className="flex items-center gap-2">
          <Phone className="h-4 w-4" />
          Звонок пациенту
        </CardTitle>
        {plan && now && (
          <span
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs font-medium",
              due ? "border-primary/30 bg-primary/10 text-primary" : "border-border bg-secondary text-muted-foreground"
            )}
          >
            {describeRelativeDay(new Date(nextTouch), now)}
          </span>
        )}
      </CardHeader>

      <CardContent className="flex flex-col gap-4 text-sm">
        {saved && (
          <div role="status" className="flex flex-col gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900">
            <p className="flex items-center gap-1.5 font-medium">
              <Check className="h-4 w-4" aria-hidden />
              Итог записан: {outcomeLabel(saved.outcome).toLowerCase()}
            </p>
            {saved.closed ? (
              <p className="text-xs">Лид закрыт как отказ, напоминаний о звонках больше не будет.</p>
            ) : (
              <p className="text-xs">
                Следующий звонок:{" "}
                {saved.nextTouch ? format(new Date(saved.nextTouch), "d MMMM", { locale: ru }) : "дата назначена"}
                {saved.note ? `. ${saved.note}` : ""}
              </p>
            )}
            {saved.hint && <p className="text-xs">{saved.hint}</p>}
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        {!plan && startable && (
          <div className="flex flex-col gap-3">
            <p className="text-muted-foreground">
              Пациент уже получил ответ клиники, но звонок не запланирован. Назначьте его, и в карточке появятся тема
              разговора и форма для итога.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="lg" onClick={() => handleStart(0)} disabled={saving}>
                Позвонить сегодня
              </Button>
              <Button size="lg" variant="outline" onClick={() => handleStart(1)} disabled={saving}>
                Позвонить завтра
              </Button>
            </div>
          </div>
        )}

        {plan && (
          <>
            <div className="flex flex-col gap-0.5">
              <p className="font-medium">{callPurposeLabel(plan)}</p>
              {plan.note && <p className="text-xs text-muted-foreground">{plan.note}</p>}
            </div>

            {showBrief && brief && (
              <section aria-label="Тема разговора" className="flex flex-col gap-3 rounded-md border border-border">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
                  <button
                    type="button"
                    onClick={() => setBriefOpen(!briefExpanded)}
                    aria-expanded={briefExpanded}
                    className="flex min-h-9 items-center gap-1.5 rounded-md text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {briefExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    Тема разговора
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-medium",
                        brief.source === "ai" ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"
                      )}
                    >
                      {brief.source === "ai" ? "с учётом переписки" : "базовая"}
                    </span>
                  </button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 gap-1.5 px-2 text-xs"
                    onClick={() => requestBrief(true)}
                    disabled={aiBusy}
                  >
                    <Sparkles className={cn("h-3.5 w-3.5", aiBusy && "animate-pulse")} />
                    {aiBusy ? "ИИ дополняет тему…" : brief.source === "ai" ? "Обновить с ИИ" : "Дополнить с ИИ"}
                  </Button>
                </div>

                {aiNote && (
                  <p role="status" className="px-3 text-xs text-muted-foreground">
                    {aiNote}
                  </p>
                )}
                {aiBusy && !aiNote && !briefExpanded && (
                  <p role="status" className="px-3 text-xs text-muted-foreground">
                    ИИ дополняет тему…
                  </p>
                )}

                {briefExpanded && (
                  <div className="flex flex-col gap-4 px-3 pb-3">
                    <div>
                      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Цель звонка</p>
                      <p className="mt-0.5">{brief.goal}</p>
                    </div>

                    <div>
                      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                        Как начать
                        {brief.openingLanguage && (
                          <span className="ml-1 font-normal normal-case">({LANGUAGE_NAMES[brief.openingLanguage]})</span>
                        )}
                      </p>
                      <p className="mt-0.5 rounded-md bg-secondary/40 px-3 py-2">{brief.opening}</p>
                    </div>

                    {brief.topics.map((topic, i) => (
                      <div key={`${i}-${topic.title}`}>
                        <p className="font-medium">{topic.title}</p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                          {topic.points.map((point, j) => (
                            <li key={j}>{point}</li>
                          ))}
                        </ul>
                      </div>
                    ))}

                    {brief.questions.length > 0 && (
                      <div>
                        <p className="flex items-center gap-1.5 font-medium">
                          <MessageCircleQuestion className="h-4 w-4" aria-hidden />
                          Что спросить
                        </p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5">
                          {brief.questions.map((q, i) => (
                            <li key={i}>{q}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {brief.cautions.length > 0 && (
                      <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
                        <p className="flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="h-4 w-4" aria-hidden />
                          Осторожно
                        </p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
                          {brief.cautions.map((c, i) => (
                            <li key={i}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            <section aria-label="Итог звонка" className="flex flex-col gap-3">
              {!formExpanded ? (
                <Button
                  variant="outline"
                  size="lg"
                  onClick={() => setFormOpen(true)}
                  className="w-full gap-2 sm:w-auto sm:self-start"
                >
                  <ClipboardPen className="h-4 w-4" aria-hidden />
                  Записать итог звонка
                </Button>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <p id="call-outcome-label" className="font-medium">
                      Чем закончился звонок?
                    </p>
                    {!due && (
                      <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => setFormOpen(false)}>
                        Свернуть
                      </Button>
                    )}
                  </div>
                  <div role="radiogroup" aria-labelledby="call-outcome-label" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {CALL_OUTCOMES.map((o) => {
                      const selected = outcome === o.id;
                      return (
                        <button
                          key={o.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => {
                            setOutcome(o.id);
                            setError(null);
                          }}
                          className={cn(
                            "flex min-h-14 flex-col items-start justify-center rounded-md border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            selected ? "border-primary bg-primary/5" : "border-border hover:bg-secondary/50"
                          )}
                        >
                          <span className="font-medium">{o.label}</span>
                          <span className="text-xs text-muted-foreground">{o.hint}</span>
                        </button>
                      );
                    })}
                  </div>

                  {outcome && (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="call-summary" className="text-xs text-muted-foreground">
                          О чём договорились
                        </Label>
                        <Textarea
                          id="call-summary"
                          value={summary}
                          onChange={(e) => setSummary(e.target.value)}
                          maxLength={2000}
                          rows={3}
                          placeholder="Что сказал пациент, что пообещали, что нужно сделать до следующего звонка"
                        />
                      </div>

                      {outcome !== "no_answer" && (
                        <div className="flex flex-col gap-1.5">
                          <p id="call-objections-label" className="text-xs text-muted-foreground">
                            Возражения пациента
                          </p>
                          <div role="group" aria-labelledby="call-objections-label" className="flex flex-wrap gap-2">
                            {CALL_OBJECTIONS.map((o) => {
                              const on = objections.includes(o.id);
                              return (
                                <button
                                  key={o.id}
                                  type="button"
                                  aria-pressed={on}
                                  onClick={() => toggleObjection(o.id)}
                                  className={cn(
                                    "min-h-9 rounded-full border px-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    on ? "border-primary bg-primary/10 font-medium text-primary" : "border-border hover:bg-secondary/50"
                                  )}
                                >
                                  {o.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {outcome === "declined" ? (
                        <div className="flex flex-col gap-1.5">
                          <Label htmlFor="call-declined-reason" className="text-xs text-muted-foreground">
                            Причина отказа
                          </Label>
                          <Input
                            id="call-declined-reason"
                            value={declinedReason}
                            onChange={(e) => setDeclinedReason(e.target.value)}
                            maxLength={500}
                            placeholder="Например: дорого, выбрали другую клинику…"
                          />
                          <p className="text-xs text-muted-foreground">
                            Лид перейдёт в «Отказ», напоминания о звонках прекратятся.
                          </p>
                        </div>
                      ) : (
                        step && (
                          <div className="flex flex-col gap-2">
                            <p id="call-next-label" className="text-xs text-muted-foreground">
                              Когда позвонить в следующий раз
                            </p>
                            <div role="radiogroup" aria-labelledby="call-next-label" className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                role="radio"
                                aria-checked={pick === "recommended"}
                                onClick={() => setPick("recommended")}
                                className={cn(
                                  "min-h-9 rounded-md border px-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  pick === "recommended" ? "border-primary bg-primary/5 font-medium" : "border-border hover:bg-secondary/50"
                                )}
                              >
                                Рекомендуем: {inDays(step.days ?? 1)}
                              </button>
                              {NEXT_CALL_PRESETS.map((p) => (
                                <button
                                  key={p.days}
                                  type="button"
                                  role="radio"
                                  aria-checked={pick === p.days}
                                  onClick={() => setPick(p.days)}
                                  className={cn(
                                    "min-h-9 rounded-md border px-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    pick === p.days ? "border-primary bg-primary/5 font-medium" : "border-border hover:bg-secondary/50"
                                  )}
                                >
                                  {p.label}
                                </button>
                              ))}
                              <button
                                type="button"
                                role="radio"
                                aria-checked={pick === "date"}
                                onClick={() => setPick("date")}
                                className={cn(
                                  "min-h-9 rounded-md border px-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  pick === "date" ? "border-primary bg-primary/5 font-medium" : "border-border hover:bg-secondary/50"
                                )}
                              >
                                Другая дата
                              </button>
                            </div>
                            {pick === "date" && (
                              <Input
                                type="date"
                                aria-label="Дата следующего звонка"
                                value={customDate}
                                min={format(now ?? new Date(), "yyyy-MM-dd")}
                                onChange={(e) => setCustomDate(e.target.value)}
                                className="w-full sm:w-48"
                              />
                            )}
                            {step.note && <p className="text-xs text-muted-foreground">Тема следующего звонка: {step.note}</p>}
                            {step.hint && <p className="text-xs text-amber-700">{step.hint}</p>}
                            {step.stage && stage === "estimate_sent" && (
                              <p className="text-xs text-muted-foreground">Лид перейдёт на этап «Ждём решения».</p>
                            )}
                          </div>
                        )
                      )}

                      <Button size="lg" onClick={handleSubmit} disabled={saving} className="w-full sm:w-auto sm:self-start">
                        {saving ? "Записываем…" : "Записать итог"}
                      </Button>
                    </>
                  )}
                </>
              )}
            </section>
          </>
        )}

        {logs.length > 0 && (
          <section aria-label="История звонков" className="flex flex-col gap-2">
            <p className="font-medium">История звонков</p>
            <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
              {visibleLogs.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-0.5 px-3 py-2">
                  <p className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{outcomeLabel(entry.outcome)}</span>
                    {now && (
                      <span className="text-xs text-muted-foreground">
                        {format(new Date(entry.at), "d MMM, HH:mm", { locale: ru })}
                      </span>
                    )}
                  </p>
                  {entry.summary && <p className="break-words text-muted-foreground">{entry.summary}</p>}
                  {entry.objections.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      Возражения: {entry.objections.map((id) => objectionLabel(id).toLowerCase()).join(", ")}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            {logs.length > HISTORY_VISIBLE && (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 self-start px-2 text-xs"
                onClick={() => setHistoryAll((v) => !v)}
              >
                {historyAll ? "Свернуть" : `Показать все (${logs.length})`}
              </Button>
            )}
          </section>
        )}
      </CardContent>
    </Card>
  );
}
