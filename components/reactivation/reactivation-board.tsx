"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, RotateCcw, Send, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PROMO_TEXTS, type PromoLanguage } from "@/lib/promo";
import { SEND_GAP_SECONDS } from "@/lib/reactivation";
import type { Board, BoardDraft } from "@/lib/reactivation-service";
import { STAGE_STYLES, stageLabel } from "@/lib/status";
import { cn } from "@/lib/utils";

const WHO: Record<BoardDraft["recent"][number]["from"], string> = {
  patient: "Пациент",
  ai: "ИИ",
  coordinator: "Координатор",
};

// Часовой пояс задан явно: иначе сервер и телефон напишут разные даты.
const day = (iso: string) =>
  new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "Asia/Dushanbe" }).format(new Date(iso));

async function call(body: Record<string, unknown>) {
  const res = await fetch("/api/reactivation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Не получилось. Попробуйте ещё раз");
  return data;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : "Нет связи с сервером");

const PROMO_LANGUAGES: Array<[PromoLanguage, string]> = [
  ["tg", "Тоҷ"],
  ["ru", "Рус"],
  ["uz", "Oʻz"],
  ["uzc", "Ўз"],
];

type Mode = "silent" | "promo";

export function ReactivationBoard({ board, initialMode = "silent" }: { board: Board; initialMode?: Mode }) {
  const router = useRouter();
  const [chosen, setMode] = useState<Mode>(initialMode);
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState("");
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown(cooldown - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const job = board.generation;
  const preparing = starting || Boolean(job?.running);

  // ИИ работает на сервере; экран только подтягивает то, что уже готово.
  const working = Boolean(job?.running) || board.drafts.some((d) => d.rewriting);
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(timer);
  }, [working, router]);

  async function prepare() {
    setStarting(true);
    setProgress("");
    try {
      await call({ action: "generate" });
      router.refresh();
    } catch (err) {
      setProgress(errorText(err));
    }
    setStarting(false);
  }

  const { skipped, optedOut, stats, today, promo, window: hours } = board;
  const mode: Mode = promo.active ? chosen : "silent";
  const drafts = board.drafts.filter((d) => Boolean(d.campaign) === (mode === "promo"));
  const promoCount = board.drafts.filter((d) => d.campaign).length;

  async function preparePromo() {
    setStarting(true);
    setProgress("");
    try {
      const { created } = await call({ action: "promo" });
      setProgress(`Добавлено сообщений: ${created}`);
      router.refresh();
    } catch (err) {
      setProgress(errorText(err));
    }
    setStarting(false);
  }

  const promoStatus =
    progress || `Отправлено по акции: ${promo.sent}. Всего сегодня ${today.sent} из ${today.limit}`;

  const status =
    progress ||
    (preparing
      ? `ИИ готовит: черновиков ${job?.created ?? 0}, пропущено ${job?.skipped ?? 0}. Страницу можно закрыть`
      : job?.error || `В очереди: ${board.waiting}. Сегодня отправлено ${today.sent} из ${today.limit}`);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="thin-scrollbar flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 p-4 sm:p-5">
          <header className="flex flex-col gap-3">
            <div>
              <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
                <RotateCcw className="h-5 w-5 text-primary" />
                Возврат
              </h1>
              <p className="text-sm text-muted-foreground">
                Замолчавшие лиды. ИИ готовит сообщение, отправляете вы.
              </p>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <Stat label="Написали" value={stats.sent} />
              <Stat label="Ответили" value={stats.replied} />
              <Stat label="Продвинулись" value={stats.advanced} />
            </div>
            {promo.active && (
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-secondary p-1" role="group" aria-label="Режим">
                <Tab active={mode === "silent"} onClick={() => (setMode("silent"), setProgress(""))}>
                  Молчащие ({board.drafts.length - promoCount})
                </Tab>
                <Tab active={mode === "promo"} onClick={() => (setMode("promo"), setProgress(""))}>
                  Акция ({promoCount})
                </Tab>
              </div>
            )}

            {mode === "silent" ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button onClick={prepare} disabled={preparing || board.waiting === 0 || today.drafts >= today.limit}>
                  {preparing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  Подготовить черновики
                </Button>
                <span className="text-xs text-muted-foreground" role="status">
                  {status}
                </span>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <p className="rounded-md border border-primary/30 bg-primary/10 p-3 text-sm">
                  Скидка 500$ на любое лечение, если поехать лечиться до 31 января. Бот тоже говорит об этом один
                  раз тем, кто ещё не слышал.
                </p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button onClick={preparePromo} disabled={starting || promo.ready === 0}>
                    {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                    Подготовить сообщения{promo.ready ? ` (${promo.ready})` : ""}
                  </Button>
                  <span className="text-xs text-muted-foreground" role="status">
                    {promoStatus}
                  </span>
                </div>
              </div>
            )}
            {!hours.open && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
                Отправка открыта с {hours.startHour}:00 до {hours.endHour}:00 по Душанбе. Черновики можно готовить и
                править сейчас.
              </p>
            )}
          </header>

          {drafts.length === 0 && (
            <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              {mode === "promo"
                ? "Сообщений об акции пока нет."
                : preparing
                ? "ИИ читает переписки. Первый черновик появится здесь."
                : board.waiting > 0
                  ? "Черновиков нет. Нажмите «Подготовить черновики»."
                  : "Сейчас некому писать."}
            </p>
          )}

          <ul className="flex flex-col gap-3">
            {drafts.map((draft) => (
              <DraftCard
                // Новый текст после «Переписать» — новая карточка, иначе осталась бы старая правка.
                key={`${draft.id}:${draft.text}`}
                draft={draft}
                open={hours.open}
                cooldown={cooldown}
                onSent={() => {
                  setProgress("");
                  setCooldown(SEND_GAP_SECONDS);
                  router.refresh();
                }}
                onChanged={() => router.refresh()}
              />
            ))}
          </ul>

          {mode === "promo" && promo.others.length > 0 && (
            <AddLeads
              others={promo.others}
              onAdd={(leadId) =>
                call({ action: "promoAdd", leadId }).then(
                  () => {
                    setProgress("");
                    router.refresh();
                  },
                  (e) => setProgress(errorText(e))
                )
              }
            />
          )}
          {mode === "silent" && skipped.length > 0 && (
            <People title={`ИИ не стал писать сегодня (${skipped.length})`}>
              {skipped.map((s) => (
                <PersonRow key={s.leadId} leadId={s.leadId} name={s.name} note={s.reason} />
              ))}
            </People>
          )}
          {mode === "silent" && optedOut.length > 0 && (
            <People title={`Не пишем (${optedOut.length})`}>
              {optedOut.map((p) => (
                <PersonRow key={p.leadId} leadId={p.leadId} name={p.name}>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => call({ action: "restore", leadId: p.leadId }).then(() => router.refresh(), (e) => setProgress(errorText(e)))}
                  >
                    Вернуть
                  </Button>
                </PersonRow>
              ))}
            </People>
          )}
        </div>
      </div>
    </div>
  );
}

function DraftCard({
  draft,
  open,
  cooldown,
  onSent,
  onChanged,
}: {
  draft: BoardDraft;
  open: boolean;
  cooldown: number;
  onSent: () => void;
  onChanged: () => void;
}) {
  const [text, setText] = useState(draft.text);
  const [editing, setEditing] = useState(false);
  const [aiContinues, setAiContinues] = useState(draft.aiContinues);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(body: Record<string, unknown>, then: () => void) {
    setBusy(true);
    setError("");
    try {
      await call(body);
      then();
    } catch (err) {
      setError(errorText(err));
      onChanged();
    }
    setBusy(false);
  }

  return (
    <li className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/dashboard/leads/${draft.leadId}`} className="font-medium hover:underline">
          {draft.name}
        </Link>
        <span className={cn("rounded-full px-2 py-0.5 text-xs", STAGE_STYLES[draft.stage])}>{stageLabel(draft.stage)}</span>
        {draft.campaign && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">Акция</span>}
        <span className="ml-auto text-xs text-muted-foreground">молчит дней: {draft.silentDays}</span>
      </div>

      <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
        {draft.recent.map((m, i) => (
          <li key={i} className="line-clamp-2 break-words">
            {day(m.at)}, <span className="font-medium">{WHO[m.from]}</span>: {m.text}
          </li>
        ))}
      </ul>

      {editing ? (
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} aria-label="Текст сообщения" />
      ) : (
        <p className="whitespace-pre-wrap break-words rounded-md bg-secondary p-3 text-sm">{text}</p>
      )}
      {draft.campaign && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Язык сообщения">
          {PROMO_LANGUAGES.map(([language, label]) => (
            <Button
              key={language}
              size="sm"
              variant={text === PROMO_TEXTS[language] ? "default" : "outline"}
              aria-pressed={text === PROMO_TEXTS[language]}
              onClick={() => setText(PROMO_TEXTS[language])}
            >
              {label}
            </Button>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">Повод: {draft.reason}</p>
      {draft.note && (
        <p className="text-xs text-amber-600 dark:text-amber-400" role="status">
          {draft.note}
        </p>
      )}

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={aiContinues} onChange={(e) => setAiContinues(e.target.checked)} />
        Если ответит, диалог ведёт ИИ
      </label>

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || draft.rewriting || !open || cooldown > 0 || !text.trim()}
          onClick={() => run({ action: "send", id: draft.id, text, aiContinues }, onSent)}
        >
          <Send className="h-3.5 w-3.5" />
          {cooldown > 0 ? `Через ${cooldown} с` : "Отправить"}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(!editing)}>
          {editing ? "Готово" : "Исправить"}
        </Button>
        {!draft.campaign && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || draft.rewriting}
            onClick={() => run({ action: "rewrite", id: draft.id }, onChanged)}
          >
            {draft.rewriting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {draft.rewriting ? "Переписываю…" : "Переписать"}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={busy}
          onClick={() => run({ action: "optout", leadId: draft.leadId }, onChanged)}
        >
          Не писать
        </Button>
      </div>
    </li>
  );
}

function Tab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn("rounded-md px-3 py-1.5 text-sm font-medium", active ? "bg-card shadow-sm" : "text-muted-foreground")}
    >
      {children}
    </button>
  );
}

/** Остальные открытые лиды: получил смету с телефона, а в CRM этого не видно. */
function AddLeads({ others, onAdd }: { others: Board["promo"]["others"]; onAdd: (leadId: string) => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState("");
  const found = others.filter((o) => o.name.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <People title={`Добавить ещё лидов (${others.length})`}>
      <li className="pb-2">
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск по имени" aria-label="Поиск по имени" />
      </li>
      {found.map((o) => (
        <PersonRow key={o.leadId} leadId={o.leadId} name={o.name} note={stageLabel(o.stage)}>
          <Button
            size="sm"
            variant="outline"
            disabled={Boolean(adding)}
            onClick={() => {
              setAdding(o.leadId);
              void onAdd(o.leadId).finally(() => setAdding(""));
            }}
          >
            {adding === o.leadId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Добавить"}
          </Button>
        </PersonRow>
      ))}
    </People>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-card p-2.5">
      <div className="text-xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

function People({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="rounded-lg border border-border bg-card p-3">
      <summary className="cursor-pointer text-sm font-medium">{title}</summary>
      <ul className="mt-2 flex flex-col divide-y divide-border">{children}</ul>
    </details>
  );
}

function PersonRow({ leadId, name, note, children }: { leadId: string; name: string; note?: string; children?: React.ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 py-2 text-sm">
      <div className="min-w-0">
        <Link href={`/dashboard/leads/${leadId}`} className="hover:underline">
          {name}
        </Link>
        {note && <p className="text-xs text-muted-foreground">{note}</p>}
      </div>
      {children}
    </li>
  );
}
