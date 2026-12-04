import { NextResponse } from "next/server";

import { getCompletenessReport, getLead } from "@/lib/db";
import { LeadNotFoundError, NothingToCheckError, runCompletenessCheck } from "@/lib/completeness-service";
import { createLogger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const log = createLogger("completeness-route");

// Доступ закрыт middleware (вход в CRM).
export async function GET(_request: Request, { params }: { params: { id: string } }) {
  const lead = await getLead(params.id);
  if (!lead) return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  return NextResponse.json({ report: await getCompletenessReport(params.id) });
}

/** Проверка по кнопке в карточке пациента. */
export async function POST(_request: Request, { params }: { params: { id: string } }) {
  try {
    const report = await runCompletenessCheck(params.id, "manual");
    return NextResponse.json({ report });
  } catch (err) {
    if (err instanceof LeadNotFoundError) {
      return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
    }
    if (err instanceof NothingToCheckError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    log.error("проверка полноты не выполнена", {
      leadId: params.id,
      message: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json({ error: "Не удалось проверить — попробуйте ещё раз" }, { status: 502 });
  }
}
