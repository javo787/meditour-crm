import { renderToStaticMarkup } from "react-dom/server";

import { ReactivationBoard } from "@/components/reactivation/reactivation-board";
import { PROMO_TEXTS } from "@/lib/promo";
import type { Board, BoardDraft } from "@/lib/reactivation-service";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

const draft = (patch: Partial<BoardDraft>): BoardDraft => ({
  id: "d1",
  leadId: "l1",
  name: "Обычный лид",
  stage: "first_contact",
  silentDays: 9,
  text: "Салом, МРТ доред?",
  reason: "МРТ",
  aiContinues: true,
  rewriting: false,
  recent: [],
  ...patch,
});

const board = (promo: Partial<Board["promo"]> = {}): Board => ({
  drafts: [
    draft({}),
    draft({ id: "d2", leadId: "l2", name: "Лид со сметой", campaign: "promo", text: PROMO_TEXTS.tg, reason: "смета отправлена" }),
  ],
  skipped: [],
  optedOut: [],
  stats: { sent: 0, replied: 0, advanced: 0 },
  today: { drafts: 1, sent: 0, limit: 15 },
  waiting: 3,
  generation: null,
  window: { open: true, startHour: 12, endHour: 17 },
  promo: { active: true, ready: 2, sent: 1, others: [{ leadId: "l3", name: "Ещё один", stage: "first_contact" }], ...promo },
});

const html = (b: Board, mode?: "promo") => renderToStaticMarkup(<ReactivationBoard board={b} initialMode={mode} />);

describe("ReactivationBoard", () => {
  it("keeps promo messages apart from the usual drafts", () => {
    const page = html(board());
    expect(page).toContain("Молчащие");
    expect(page).toContain("Акция");
    expect(page).toContain("Обычный лид");
    expect(page).toContain("Переписать");
    expect(page).not.toContain("Лид со сметой");
  });

  it("shows the offer, its drafts, a language choice and who can be added", () => {
    const page = html(board(), "promo");
    expect(page).toContain("500$");
    expect(page).toContain("Лид со сметой");
    expect(page).toContain("Ўз");
    expect(page).toContain("Ещё один");
    expect(page).toContain("Подготовить сообщения (2)");
    expect(page).not.toContain("Обычный лид");
    expect(page).not.toContain("Переписать");
  });

  it("has no promo tab outside the promo", () => {
    const page = html({ ...board({ active: false, ready: 0, others: [] }), drafts: [draft({})] }, "promo");
    expect(page).not.toContain("Акция");
    expect(page).toContain("Обычный лид");
  });
});
