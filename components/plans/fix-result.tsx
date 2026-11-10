"use client";

import { CheckCircle2, CircleAlert, Undo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { PlanFixOutcome } from "@/lib/plans/fix-shared";

export interface FixResultNoticeProps {
  outcome: PlanFixOutcome;
  /** Отменить можно, пока план не менялся после исправления. */
  canUndo: boolean;
  onUndo: () => void;
  onClose: () => void;
}

// Итог кнопки «Исправить»: что ИИ изменил (было → стало, с причиной), что осталось на человеке, и «Отменить».
export function FixResultNotice({ outcome, canUndo, onUndo, onClose }: FixResultNoticeProps) {
  const { changes, unresolved, resolved, remaining } = outcome;
  const fixed = changes.length > 0;
  return (
    <section role="status" aria-live="polite" className="space-y-3 rounded-lg border border-border bg-card p-3">
      <div className="flex items-start gap-2">
        {fixed ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
        ) : (
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">
            {fixed ? `ИИ внёс правки: ${changes.length}` : "Автоматически исправить не удалось"}
          </h2>
          {fixed ? (
            <p className="text-xs text-muted-foreground">
              Предупреждений исправлено: {resolved} из {resolved + remaining}. Проверьте изменения ниже.
            </p>
          ) : null}
        </div>
      </div>

      {fixed ? (
        <ul className="divide-y divide-border overflow-hidden rounded-md border border-border text-sm">
          {changes.map((change) => (
            <li key={change.path} className="space-y-1 px-3 py-2">
              <p className="text-xs font-medium text-muted-foreground">{change.label}</p>
              <p className="break-words text-muted-foreground line-through">{change.before || "(пусто)"}</p>
              <p className="break-words font-medium">{change.after}</p>
              {change.reason ? <p className="text-xs text-muted-foreground">{change.reason}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {unresolved.length > 0 ? (
        <div className="space-y-1">
          <p className="text-sm font-medium">Решить нужно вам:</p>
          <ul className="space-y-1 text-sm">
            {unresolved.map((item, index) => (
              <li key={`${item.message}-${index}`} className="break-words">
                {item.message} <span className="text-muted-foreground">— {item.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {fixed && canUndo ? (
          <Button size="sm" variant="outline" onClick={onUndo}>
            <Undo2 className="mr-1.5 h-4 w-4" aria-hidden />
            Отменить исправление
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onClose}>
          Скрыть
        </Button>
      </div>
    </section>
  );
}
