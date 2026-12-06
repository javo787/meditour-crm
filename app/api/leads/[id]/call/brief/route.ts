import { NextResponse } from "next/server";
import { z } from "zod";

import { baseBriefFor, ensureAiBrief } from "@/lib/call-brief-service";
import { getCallLogs, getLead } from "@/lib/db";

export const dynamic = "force-dynamic";

const schema = z.object({ force: z.boolean().optional() });

/**
 * Дополнить тему звонка с помощью ИИ (один раз на звонок; force обновляет). Если ИИ недоступен,
 * отвечаем базовой темой и сообщаем об этом: звонку это не мешает.
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  const parsed = schema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Некорректные данные" }, { status: 400 });

  const lead = await getLead(params.id);
  if (!lead) return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  if (!lead.callPlan) return NextResponse.json({ error: "Звонок не запланирован" }, { status: 409 });

  const ai = await ensureAiBrief(params.id, { force: parsed.data.force });
  if (ai) return NextResponse.json({ brief: ai, aiAvailable: true });

  const logs = await getCallLogs(params.id);
  return NextResponse.json({ brief: baseBriefFor(lead, logs), aiAvailable: false });
}
