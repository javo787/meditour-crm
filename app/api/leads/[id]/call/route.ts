import { NextResponse } from "next/server";
import { z } from "zod";

import { getBriefForDisplay } from "@/lib/call-brief-service";
import { applyCallResult, canStartCall, crmTimezone, touchInDays } from "@/lib/call-plan";
import { addCallLog, getCallLogs, getLead, setCallPlan, updateLead } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { endOfDayInZone } from "@/lib/touches";

export const dynamic = "force-dynamic";

const log = createLogger("api:call");

const resultSchema = z.object({
  outcome: z.enum(["ready", "thinking", "needs_info", "callback", "no_answer", "declined"]),
  summary: z.string().trim().max(2000).optional(),
  objections: z.array(z.string().max(40)).max(10).optional(),
  nextTouch: z.string().datetime({ offset: true }).optional(),
  declinedReason: z.string().trim().max(500).optional(),
  /** План, к которому относится итог: защита от повторной записи того же звонка. */
  planCreatedAt: z.string().max(40).optional(),
});

const startSchema = z.object({ nextTouch: z.string().datetime({ offset: true }).optional() });

/** Начало сегодняшнего дня по часовому поясу CRM: раньше него назначать звонок нельзя. */
function startOfToday(now: Date): number {
  return endOfDayInZone(now, crmTimezone()).getTime() - 86_399_999;
}

export async function GET(_request: Request, { params }: { params: { id: string } }) {
  const lead = await getLead(params.id);
  if (!lead) return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  const logs = await getCallLogs(params.id);
  const brief = await getBriefForDisplay(lead, logs);
  return NextResponse.json({ plan: lead.callPlan ?? null, nextTouch: lead.nextTouch, brief, logs });
}

/** Записать итог звонка: журнал, следующее касание, этап, новый план. */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  const body = await request.json().catch(() => null);
  const parsed = resultSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Некорректные данные" }, { status: 400 });
  const input = parsed.data;

  const lead = await getLead(params.id);
  if (!lead) return NextResponse.json({ error: "Лид не найден" }, { status: 404 });

  if (lead.callPlan && input.planCreatedAt && input.planCreatedAt !== lead.callPlan.createdAt) {
    return NextResponse.json(
      { error: "Итог этого звонка уже записан. Обновите страницу.", code: "stale-plan" },
      { status: 409 }
    );
  }

  const now = new Date();
  if (input.outcome !== "declined" && input.nextTouch && Date.parse(input.nextTouch) < startOfToday(now)) {
    return NextResponse.json({ error: "Дата следующего звонка не может быть в прошлом" }, { status: 400 });
  }

  const effects = applyCallResult(lead, input, now, crmTimezone());
  const entry = await addCallLog(lead.id, effects.log);
  await updateLead(lead.id, effects.leadPatch);
  const updated = await setCallPlan(lead.id, effects.plan);
  log.info("итог звонка записан", { leadId: lead.id, outcome: input.outcome, attempt: effects.log.attempt });

  return NextResponse.json({
    entry,
    plan: updated?.callPlan ?? null,
    nextTouch: updated?.nextTouch ?? effects.leadPatch.nextTouch ?? lead.nextTouch,
    stage: updated?.stage ?? lead.stage,
    next: effects.next,
  });
}

/** Запланировать звонок вручную: для лидов, которые уже были в «Смета отправлена» до появления задачи. */
export async function PUT(request: Request, { params }: { params: { id: string } }) {
  const body = await request.json().catch(() => ({}));
  const parsed = startSchema.safeParse(body ?? {});
  if (!parsed.success) return NextResponse.json({ error: "Некорректные данные" }, { status: 400 });

  const lead = await getLead(params.id);
  if (!lead) return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  if (!canStartCall(lead)) {
    return NextResponse.json({ error: "Звонок уже запланирован или лид ещё не получил ответ клиники" }, { status: 409 });
  }

  const now = new Date();
  const nextTouch = parsed.data.nextTouch ?? touchInDays(0, now, crmTimezone());
  if (Date.parse(nextTouch) < startOfToday(now)) {
    return NextResponse.json({ error: "Дата звонка не может быть в прошлом" }, { status: 400 });
  }

  await updateLead(lead.id, { nextTouch, noResponse: false });
  const updated = await setCallPlan(lead.id, {
    purpose: "after_estimate",
    attempt: 1,
    note: "Убедиться, что пациент получил и понял ответ клиники, и договориться о следующем шаге",
    createdAt: now.toISOString(),
  });
  return NextResponse.json({ plan: updated?.callPlan ?? null, nextTouch });
}
