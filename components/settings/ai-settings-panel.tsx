"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Zap } from "lucide-react";

import { SettingsCard } from "@/components/settings/settings-card";
import { cn } from "@/lib/utils";

interface AiSettingsState {
  promptCacheEnabled: boolean;
}

export function AiSettingsPanel() {
  const [settings, setSettings] = useState<AiSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/settings/ai");
      if (!res.ok) throw new Error("load");
      setSettings(await res.json());
    } catch {
      setError("Не удалось загрузить настройки ИИ.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function toggle() {
    if (!settings || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/ai", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ promptCacheEnabled: !settings.promptCacheEnabled }),
      });
      if (!res.ok) throw new Error("patch");
      setSettings(await res.json());
    } catch {
      setError("Не удалось сохранить. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  const enabled = settings?.promptCacheEnabled ?? false;

  return (
    <SettingsCard
      icon={Zap}
      title="Экономия запросов ИИ"
      description="Кэш инструкции бота: повторяющаяся часть каждого запроса обходится заметно дешевле."
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p id="prompt-cache-label" className="text-sm font-medium">
            Кэшировать инструкцию бота
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Включайте, когда у ИИ-сервиса подключён платный тариф. На бесплатном тарифе кэш не создаётся, и такие
            запросы только впустую расходуют дневной лимит, поэтому оставьте выключенным.
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            Переключатель действует сразу. Уже созданный кэш сам исчезает в течение часа.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby="prompt-cache-label"
          disabled={!settings || busy}
          onClick={toggle}
          className={cn(
            "relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-transparent transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            "disabled:cursor-not-allowed disabled:opacity-60",
            enabled ? "bg-primary" : "bg-input"
          )}
        >
          <span
            className={cn(
              "inline-block h-5 w-5 rounded-full bg-background shadow transition-transform",
              enabled ? "translate-x-5" : "translate-x-0.5"
            )}
          />
        </button>
      </div>
      <p className="flex items-center gap-2 text-sm" aria-live="polite">
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {settings ? (
          <span className={enabled ? "font-medium text-emerald-600" : "text-muted-foreground"}>
            Сейчас: {enabled ? "включено" : "выключено"}
          </span>
        ) : (
          !error && <span className="text-muted-foreground">Загрузка…</span>
        )}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </SettingsCard>
  );
}
