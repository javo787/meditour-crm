import { NextResponse } from "next/server";
import { z } from "zod";

import {
  addToPromo,
  dismissForever,
  getBoard,
  preparePromo,
  restoreLead,
  startRewrite,
  sendReactivation,
  startGeneration,
} from "@/lib/reactivation-service";

export const dynamic = "force-dynamic";

// Доступ закрыт входом в CRM (см. matcher в middleware.ts): отсюда уходят сообщения пациентам.
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("generate") }),
  z.object({ action: z.literal("send"), id: z.string().min(1), text: z.string().trim().min(1).max(2000), aiContinues: z.boolean() }),
  z.object({ action: z.literal("rewrite"), id: z.string().min(1) }),
  z.object({ action: z.literal("optout"), leadId: z.string().min(1) }),
  z.object({ action: z.literal("restore"), leadId: z.string().min(1) }),
  z.object({ action: z.literal("promo") }),
  z.object({ action: z.literal("promoAdd"), leadId: z.string().min(1) }),
]);

function answer(result: { ok: true; created?: number } | { ok: false; status: number; error: string }) {
  return result.ok
    ? NextResponse.json(result)
    : NextResponse.json({ error: result.error }, { status: result.status });
}

export async function GET() {
  return NextResponse.json(await getBoard());
}

export async function POST(request: Request) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Некорректный запрос" }, { status: 400 });
  const body = parsed.data;

  if (body.action === "generate") return NextResponse.json(startGeneration());
  if (body.action === "send") {
    return answer(await sendReactivation(body.id, { text: body.text, aiContinues: body.aiContinues }));
  }
  if (body.action === "rewrite") return answer(await startRewrite(body.id));
  if (body.action === "promo") return answer(await preparePromo());
  if (body.action === "promoAdd") return answer(await addToPromo(body.leadId));
  if (body.action === "optout") await dismissForever(body.leadId);
  else await restoreLead(body.leadId);
  return NextResponse.json({ ok: true });
}
