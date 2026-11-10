import { NextResponse } from "next/server";
import { z } from "zod";

import { createLogger, newRequestId } from "@/lib/logger";
import { effectiveGeneration, getPlan, savePlan } from "@/lib/plans/db";
import { evaluatePlan } from "@/lib/plans/evaluate";
import { fixPlanContent } from "@/lib/plans/fix";
import { MAX_FIX_WARNINGS, isAiFixable, type PlanFixOutcome } from "@/lib/plans/fix-shared";
import type { PlanWarning } from "@/lib/plans/schema";
import { PlanInputError, prepareSource } from "@/lib/plans/source";

export const dynamic = "force-dynamic";
// Один запрос к модели; в запас — на повтор по запасной модели.
export const maxDuration = 120;

const log = createLogger("plan-fix-route");

const bodySchema = z.object({
  version: z.number().int().min(1), // версия, которую человек видел на экране (правки уже сохранены)
  warnings: z
    .array(
      z.object({
        code: z.string().max(60),
        level: z.enum(["error", "warn", "info"]),
        message: z.string().max(600),
        path: z.string().max(200).optional(),
      }),
    )
    .min(1)
    .max(MAX_FIX_WARNINGS),
});

const warningKey = (w: PlanWarning) => `${w.code}|${w.path ?? ""}|${w.message}`;

// «Исправить» в панели «Нужно проверить». Предупреждения берём из сохранённого плана (по коду и тексту), а не
// верим присланным: исправляется только то, что действительно есть в плане и что ИИ вообще может исправить.
export async function POST(request: Request, { params }: { params: { id: string } }) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Некорректный запрос", code: "invalid" }, { status: 400 });
  }
  const body = parsed.data;

  const current = await getPlan(params.id);
  if (!current) return NextResponse.json({ error: "План не найден" }, { status: 404 });
  if (effectiveGeneration(current.generation).state === "running") {
    return NextResponse.json({ error: "Идёт генерация плана. Дождитесь окончания.", code: "generating" }, { status: 409 });
  }
  if (!current.content) {
    return NextResponse.json({ error: "В плане ещё нет содержимого", code: "empty" }, { status: 409 });
  }
  if (current.version !== body.version) {
    return NextResponse.json(
      { error: "План изменён — обновите страницу и повторите", code: "conflict" },
      { status: 409 },
    );
  }

  const requested = new Set(body.warnings.map((w) => `${w.code}|${w.message}`));
  const targets = current.warnings.filter((w) => requested.has(`${w.code}|${w.message}`) && isAiFixable(w));
  if (targets.length === 0) {
    return NextResponse.json(
      { error: "Эти предупреждения ИИ исправить не может — нужно решение человека", code: "nothing-to-fix" },
      { status: 400 },
    );
  }

  // Письмо для модели готовим так же, что и при генерации; если очистка не прошла — берём как есть.
  let source = current.source.text;
  try {
    source = prepareSource(current.source.text);
  } catch (err) {
    if (!(err instanceof PlanInputError)) throw err;
  }

  const requestId = newRequestId();
  let fix;
  try {
    fix = await fixPlanContent({ content: current.content, source, warnings: targets, requestId });
  } catch (err) {
    log.child(requestId).error("не удалось подготовить исправление", {
      planId: params.id,
      message: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json(
      { error: "ИИ не смог подготовить исправление. Попробуйте ещё раз.", code: "fix-failed" },
      { status: 502 },
    );
  }

  const outcome = (warnings: PlanWarning[]): PlanFixOutcome => {
    const left = new Set(warnings.map((w) => `${w.code}|${w.message}`));
    const remaining = targets.filter((w) => left.has(`${w.code}|${w.message}`)).length;
    return { changes: fix.changes, unresolved: fix.unresolved, resolved: targets.length - remaining, remaining };
  };

  // Ничего не поменялось (нужно решение человека): план не трогаем.
  if (fix.changes.length === 0) {
    return NextResponse.json({ plan: current, ...outcome(current.warnings) });
  }

  // Исправление не должно создавать новых красных предупреждений.
  const warnings = await evaluatePlan({
    sourceText: current.source.text,
    leadId: current.leadId,
    content: fix.content,
    options: current.options,
    now: new Date(),
  });
  const before = new Set(current.warnings.map(warningKey));
  const introduced = warnings.filter((w) => w.level === "error" && !before.has(warningKey(w)));
  if (introduced.length > 0) {
    log.child(requestId).warn("исправление создало бы новые ошибки — не применено", {
      planId: params.id,
      codes: introduced.map((w) => w.code),
    });
    return NextResponse.json(
      {
        error: `Исправление создало бы новую ошибку («${introduced[0].message}»), поэтому не применено.`,
        code: "worse",
        unresolved: fix.unresolved,
      },
      { status: 422 },
    );
  }

  const saved = await savePlan(params.id, { version: body.version, content: fix.content, warnings });
  if (!saved.ok) {
    if (saved.reason === "not-found") return NextResponse.json({ error: "План не найден" }, { status: 404 });
    return NextResponse.json(
      {
        error:
          saved.reason === "generating"
            ? "Идёт генерация плана. Дождитесь окончания."
            : "План изменён другим пользователем — обновите страницу",
        code: saved.reason,
      },
      { status: 409 },
    );
  }
  return NextResponse.json({ plan: saved.plan, ...outcome(saved.plan.warnings) });
}
