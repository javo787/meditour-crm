import { NextResponse } from "next/server";
import { z } from "zod";

import { getAiSettings, updateAiSettings } from "@/lib/ai-settings";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  promptCacheEnabled: z.boolean().optional(),
});

// Доступ закрыт middleware (вход в CRM).
export async function GET() {
  return NextResponse.json(await getAiSettings());
}

export async function PATCH(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Некорректные данные" }, { status: 400 });
  }
  try {
    return NextResponse.json(await updateAiSettings(parsed.data));
  } catch {
    return NextResponse.json({ error: "Не удалось сохранить настройку" }, { status: 500 });
  }
}
