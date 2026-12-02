"use client";

import { memo, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { format, formatDistanceToNow } from "date-fns";
import { ru } from "date-fns/locale";
import { Check, ClipboardCopy, Loader2, Lock, RefreshCw, ScrollText } from "lucide-react";

import { SettingsCard } from "@/components/settings/settings-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  closedReasonText,
  formatLogsForCopy,
  LEVEL_FILTER_LABELS,
  mergeById,
  mergeSources,
  SOURCE_FILTER_LABELS,
  SOURCE_SHORT_LABELS,
  type SourcesInfo,
} from "@/lib/ops-logs/format";
import type { LogEntry, LogLevel, LogSource } from "@/lib/ops-logs/types";
import { cn } from "@/lib/utils";

interface LogsResponse {
  items: LogEntry[];
  hasMore: boolean;
  truncated: boolean;
  sources: SourcesInfo | null;
  retentionDays: number;
}

type Phase = "loading" | "error" | "locked" | "closed" | "open";
type SourceFilter = "all" | LogSource;
type LevelFilter = keyof typeof LEVEL_FILTER_LABELS;

const SOURCE_ORDER: LogSource[] = ["app", "gateway", "guard"];
const PAGE_SIZE = 100;
const POLL_MS = 5000;
const SEARCH_DEBOUNCE_MS = 400;

const LEVEL_STYLES: Record<LogLevel, { border: string; text: string }> = {
  error: { border: "border-destructive", text: "text-destructive" },
  warn: { border: "border-amber-500", text: "text-amber-700 dark:text-amber-400" },
  info: { border: "border-transparent", text: "" },
  debug: { border: "border-transparent", text: "text-muted-foreground" },
};

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Страница открыта не по https или браузер не дал доступ — запасной путь через скрытое поле.
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

const LogRow = memo(function LogRow({ entry }: { entry: LogEntry }) {
  const date = new Date(entry.ts);
  const style = LEVEL_STYLES[entry.level];
  return (
    <li className={cn("flex flex-col gap-0.5 border-l-2 px-2 py-1 sm:flex-row sm:gap-2", style.border)}>
      <div className="flex shrink-0 gap-2 text-muted-foreground">
        <time dateTime={entry.ts} title={format(date, "dd.MM.yyyy HH:mm:ss.SSS")} className="tabular-nums">
          {format(date, "dd.MM HH:mm:ss")}
        </time>
        <span className="w-12 shrink-0">{SOURCE_SHORT_LABELS[entry.source]}</span>
      </div>
      <span className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words", style.text)}>{entry.message}</span>
    </li>
  );
});

function UnlockForm({
  notice,
  onUnlocked,
  onClosed,
}: {
  notice: string | null;
  onUnlocked: () => void;
  onClosed: (reason: string | null) => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/logs/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        setPassword("");
        onUnlocked();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { reason?: string; retryAfterSec?: number };
      if (res.status === 503) onClosed(data.reason ?? null);
      else if (res.status === 429) {
        const minutes = Math.max(1, Math.ceil((data.retryAfterSec ?? 900) / 60));
        setError(`Слишком много неверных попыток. Повторите через ${minutes} мин.`);
      } else setError("Неверный пароль.");
    } catch {
      setError("Не удалось связаться с сервером. Проверьте соединение.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      {notice && (
        <p role="status" className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <div className="flex gap-2">
        <Input
          type="password"
          name="logs-password"
          autoComplete="off"
          aria-label="Пароль доступа к журналам"
          placeholder="Пароль доступа"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        <Button type="submit" disabled={busy || !password}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          Открыть
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

export function LogsPanel() {
  const [phase, setPhase] = useState<Phase>("loading");
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [source, setSource] = useState<SourceFilter>("all");
  const [level, setLevel] = useState<LevelFilter>("all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [follow, setFollow] = useState(false);

  const [items, setItems] = useState<LogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [sources, setSources] = useState<SourcesInfo | null>(null);
  const [retentionDays, setRetentionDays] = useState(3);
  const [busy, setBusy] = useState<"load" | "more" | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  const itemsRef = useRef<LogEntry[]>([]);
  // Растёт при каждой смене фильтров: ответы на устаревшие запросы выбрасываем.
  const generation = useRef(0);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  // Была ли лента открыта: «Время доступа истекло» уместно только после работы, а не при первом заходе.
  const wasOpen = useRef(false);

  const setList = useCallback((next: LogEntry[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const fetchPage = useCallback(
    async (kind: "first" | "older" | "newer") => {
      if (kind !== "first" && (inFlight.current || itemsRef.current.length === 0)) return;
      const gen = kind === "first" ? ++generation.current : generation.current;
      inFlight.current = true;
      if (kind === "first") setBusy("load");
      else if (kind === "older") setBusy("more");

      const params = new URLSearchParams({ source, level, limit: String(PAGE_SIZE) });
      if (debouncedQuery) params.set("q", debouncedQuery);
      if (kind === "older") params.set("before", itemsRef.current[itemsRef.current.length - 1].id);
      if (kind === "newer") params.set("after", itemsRef.current[0].id);

      try {
        const res = await fetch(`/api/settings/logs?${params}`, { cache: "no-store" });
        if (gen !== generation.current) return;
        if (res.status === 401) {
          setList([]);
          setFollow(false);
          setNotice(wasOpen.current ? "Время доступа истекло. Введите пароль снова." : null);
          wasOpen.current = false;
          setPhase("locked");
          return;
        }
        if (res.status === 503) {
          const data = (await res.json().catch(() => ({}))) as { reason?: string };
          setClosedReason(data.reason ?? null);
          setPhase("closed");
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as LogsResponse;
        if (gen !== generation.current) return;

        wasOpen.current = true;
        setPhase("open");
        setLoadError(null);
        setRetentionDays(data.retentionDays);
        if (kind === "first") {
          setList(data.items);
          setHasMore(data.hasMore);
          setSources(data.sources);
        } else if (kind === "older") {
          setList(mergeById(itemsRef.current, data.items, "end"));
          setHasMore(data.hasMore);
        } else if (data.truncated) {
          // Новых записей набралось больше страницы: проще загрузить список заново, чем клеить с дырой.
          inFlight.current = false;
          void fetchPage("first");
          return;
        } else if (data.items.length > 0) {
          setList(mergeById(itemsRef.current, data.items, "start"));
          setSources((prev) => mergeSources(prev, data.items));
        }
      } catch {
        if (gen === generation.current) {
          // Первая загрузка не удалась — без этого панель осталась бы в «Проверяем доступ…» навсегда.
          if (kind === "first") setPhase((current) => (current === "loading" ? "error" : current));
          if (kind !== "newer") {
            setLoadError("Не удалось загрузить журнал. Проверьте соединение и нажмите «Обновить».");
          }
        }
      } finally {
        if (gen === generation.current) {
          inFlight.current = false;
          setBusy(null);
        }
      }
    },
    [source, level, debouncedQuery, setList],
  );

  // Первая загрузка выясняет, открыт ли раздел; дальше любая смена фильтров перезагружает ленту.
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      void fetchPage("first");
      return;
    }
    if (phase === "open") void fetchPage("first");
    // phase намеренно не в зависимостях: смена фазы сама перезагрузку не запускает
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchPage]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!follow || phase !== "open") return;
    const timer = setInterval(() => {
      if (!document.hidden) void fetchPage("newer");
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [follow, phase, fetchPage]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function lock() {
    try {
      await fetch("/api/settings/logs/lock", { method: "POST" });
    } catch {
      // кука и так истечёт; главное — убрать записи с экрана
    }
    setList([]);
    setFollow(false);
    setNotice(null);
    wasOpen.current = false;
    setPhase("locked");
  }

  async function copyAll() {
    setCopied((await copyToClipboard(formatLogsForCopy(itemsRef.current))) ? "ok" : "fail");
  }

  if (phase === "loading") {
    return (
      <SettingsCard icon={ScrollText} title="Журналы" description="Проверяем доступ…">
        <div className="h-9 animate-pulse rounded-md bg-muted" aria-label="Загрузка" />
      </SettingsCard>
    );
  }

  if (phase === "error") {
    return (
      <SettingsCard icon={ScrollText} title="Журналы" description="Не удалось проверить доступ.">
        <div className="flex flex-col items-start gap-3">
          <p role="alert" className="text-sm text-destructive">
            Не удалось связаться с сервером. Проверьте соединение и повторите.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setPhase("loading");
              void fetchPage("first");
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Повторить
          </Button>
        </div>
      </SettingsCard>
    );
  }

  if (phase === "closed") {
    return (
      <SettingsCard icon={Lock} title="Журналы" description="Раздел сейчас закрыт.">
        <p className="text-sm text-muted-foreground">{closedReasonText(closedReason)}</p>
      </SettingsCard>
    );
  }

  if (phase === "locked") {
    return (
      <SettingsCard
        icon={Lock}
        title="Журналы"
        description="Раздел для администратора. Нужен отдельный пароль, не тот, что для входа в CRM."
      >
        <UnlockForm
          notice={notice}
          onUnlocked={() => {
            setNotice(null);
            setPhase("open");
            void fetchPage("first");
          }}
          onClosed={(reason) => {
            setClosedReason(reason);
            setPhase("closed");
          }}
        />
      </SettingsCard>
    );
  }

  const filtersActive = source !== "all" || level !== "all" || debouncedQuery !== "";

  return (
    <SettingsCard
      icon={ScrollText}
      title="Журналы"
      description={`События приложения и сервера связи за последние ${retentionDays} сут. Записи очищаются от паролей, ключей и части номеров телефонов.`}
    >
      <div className="flex flex-col gap-3">
        <div role="radiogroup" aria-label="Источник" className="flex flex-wrap gap-1.5">
          {(Object.keys(SOURCE_FILTER_LABELS) as SourceFilter[]).map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={source === id}
              onClick={() => setSource(id)}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                source === id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-input bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              {SOURCE_FILTER_LABELS[id]}
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            type="search"
            aria-label="Поиск по журналу"
            placeholder="Поиск по тексту"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="sm:flex-1"
          />
          <select
            aria-label="Какие записи показывать"
            value={level}
            onChange={(e) => setLevel(e.target.value as LevelFilter)}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {(Object.keys(LEVEL_FILTER_LABELS) as LevelFilter[]).map((id) => (
              <option key={id} value={id}>
                {LEVEL_FILTER_LABELS[id]}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={follow ? "default" : "outline"}
            size="sm"
            aria-pressed={follow}
            onClick={() => setFollow((value) => !value)}
          >
            <span
              className={cn("h-2 w-2 rounded-full", follow ? "animate-pulse bg-primary-foreground" : "bg-muted-foreground")}
              aria-hidden="true"
            />
            Следить
          </Button>
          <Button variant="outline" size="sm" onClick={() => void fetchPage("first")} disabled={busy === "load"}>
            <RefreshCw className={cn("h-3.5 w-3.5", busy === "load" && "animate-spin")} />
            Обновить
          </Button>
          <Button variant="outline" size="sm" onClick={copyAll} disabled={items.length === 0}>
            {copied === "ok" ? <Check className="h-3.5 w-3.5" /> : <ClipboardCopy className="h-3.5 w-3.5" />}
            {copied === "ok" ? "Скопировано" : copied === "fail" ? "Не удалось скопировать" : "Копировать"}
          </Button>
          {/* Не в шапке карточки: на узком экране кнопка там сжимала описание в узкую колонку. */}
          <Button variant="outline" size="sm" onClick={lock} className="sm:ml-auto">
            <Lock className="h-3.5 w-3.5" />
            Закрыть доступ
          </Button>
        </div>

        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Последние записи по источникам">
          {SOURCE_ORDER.map((id) => {
            const last = sources?.[id]?.lastAt;
            return (
              <li key={id}>
                {SOURCE_FILTER_LABELS[id]}:{" "}
                {last ? formatDistanceToNow(new Date(last), { addSuffix: true, locale: ru }) : "записей нет"}
              </li>
            );
          })}
        </ul>
      </div>

      {loadError && (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      )}

      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          {busy === "load"
            ? "Загружаем…"
            : filtersActive
              ? "По выбранным условиям записей нет."
              : "Записей пока нет."}
        </p>
      ) : (
        <ol
          aria-label="Записи журнала"
          className="max-h-[65vh] overflow-auto rounded-lg border bg-muted/30 font-mono text-xs leading-relaxed"
        >
          {items.map((entry) => (
            <LogRow key={entry.id} entry={entry} />
          ))}
        </ol>
      )}

      {hasMore && (
        <Button variant="outline" size="sm" onClick={() => void fetchPage("older")} disabled={busy === "more"}>
          {busy === "more" && <Loader2 className="h-4 w-4 animate-spin" />}
          Показать более ранние
        </Button>
      )}
    </SettingsCard>
  );
}
