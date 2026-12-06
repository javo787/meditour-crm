import { NextResponse } from "next/server";
import { z } from "zod";
import { planAfterEstimate } from "@/lib/call-plan";
import { addMessage, getLead, updateLead, updateTeamSettings } from "@/lib/db";
import { sendDay0 } from "@/lib/follow-up";
import { isUnassigned } from "@/lib/team";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  stage: z
    .enum([
      "new",
      "first_contact",
      "consult_scheduled",
      "consult_done",
      "estimate_sent",
      "awaiting_decision",
      "won",
      "declined",
    ])
    .optional(),
  aiPaused: z.boolean().optional(),
  nextTouch: z.string().datetime({ offset: true }).optional(),
  noResponse: z.boolean().optional(),
  assignee: z.string().trim().min(1).max(60).optional(),
  notes: z.string().max(4000).optional(),
  declinedReason: z.string().max(500).optional(),
  source: z.string().max(200).optional(),
  campaign: z.string().max(300).optional(),
  homeLocation: z.string().max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

export async function GET(
  _request: Request,
  { params }: { params: { id: string } }
) {
  const lead = await getLead(params.id);
  if (!lead) {
    return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  }
  return NextResponse.json({ lead });
}

export async function PATCH(
  request: Request,
  { params }: { params: { id: string } }
) {
  const body = await request.json().catch(() => null);
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Некорректные данные" }, { status: 400 });
  }

  const before = await getLead(params.id);
  if (!before) {
    return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  }

  const enteringEstimateSent =
    parsed.data.stage === "estimate_sent" && before.stage !== "estimate_sent";

  // Новая дата касания, назначенная вручную, значит «напомните мне» — лид
  // снова в работе, даже если до этого был помечен «без ответа».
  const reviveByNextTouch =
    parsed.data.nextTouch !== undefined && parsed.data.noResponse === undefined;

  // Ответ клиники отправлен пациенту: через день координатору звонить. Срок звонка — это касание лида
  // (его видно в «Касаниях» и в числе на меню); явную дату из того же запроса не перебиваем.
  const now = new Date();
  const call = enteringEstimateSent ? planAfterEstimate(now) : null;

  const lead = await updateLead(params.id, {
    ...parsed.data,
    ...(reviveByNextTouch ? { noResponse: false } : {}),
    ...(enteringEstimateSent
      ? { estimateSentAt: now.toISOString(), followUpStep: 0 }
      : {}),
    ...(call
      ? {
          callPlan: call.plan,
          ...(parsed.data.nextTouch === undefined ? { nextTouch: call.nextTouch } : {}),
          ...(parsed.data.noResponse === undefined ? { noResponse: false } : {}),
        }
      : {}),
  });
  if (!lead) {
    return NextResponse.json({ error: "Лид не найден" }, { status: 404 });
  }

  // Новое имя ответственного попадает в список команды — потом его можно
  // выбрать одним тапом у других лидов.
  if (parsed.data.assignee && !isUnassigned(parsed.data.assignee)) {
    await updateTeamSettings({ addMember: parsed.data.assignee }).catch(() => undefined);
  }

  if (parsed.data.aiPaused !== undefined) {
    await addMessage(
      params.id,
      "coordinator",
      parsed.data.aiPaused
        ? "— ИИ поставлен на паузу координатором —"
        : "— ИИ снова ведёт диалог —"
    );
  }

  if (enteringEstimateSent) {
    await sendDay0(lead);
  }

  return NextResponse.json({ lead });
}
