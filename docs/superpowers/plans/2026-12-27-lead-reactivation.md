# Возврат замолчавших лидов — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** экран «Возврат», где ИИ готовит черновики замолчавшим лидам, а человек отправляет.

**Architecture:** чистая логика отбора (`lib/reactivation.ts`) отдельно от обращения к ИИ
(`lib/reactivation-draft.ts`), базы (`lib/reactivation-store.ts`) и действий
(`lib/reactivation-service.ts`). Маршруты и экран тонкие.

**Tech Stack:** Next.js 14, TypeScript, MongoDB, Gemini (`generateWithFallback`), Jest.

**Spec:** `docs/superpowers/specs/2026-12-27-lead-reactivation-design.md`

## Global Constraints

- Без человека пациенту не уходит ничего.
- `DAILY_LIMIT = 15`, `DAILY_AI_CALLS = 40`, `SEND_GAP_SECONDS = 45`, `MAX_ATTEMPTS = 2`,
  `ATTEMPT_GAP_DAYS = 7`, `SILENCE_DAYS = 7`, `WARM_SILENCE_DAYS = 3`, порция генерации 3.
- Окно отправки: `callWindowConfig` из `lib/call-window.ts` (12–17, Asia/Dushanbe).
- Тексты пациенту: tg/ru кириллицей, uz латиницей, без арабской графики, цен, ссылок и точки в конце.
- Новых зависимостей нет. Интерфейс на русском.

## Review Focus

- Двойное нажатие «Отправить» → уходит одно сообщение (задача 3).
- Пациент написал между черновиком и отправкой → отказ «устарел» (задача 3).
- Шлюз не доставил (`@lid`, обрыв) → черновик остаётся, в счётчики не идёт (задача 3).
- ИИ вернул цену, арабскую графику или не JSON → черновика нет (задача 2).
- Кончилась квота ИИ посреди порции → готовое сохраняется, понятное сообщение (задача 3).

---

### Task 1: отбор

**Files:** Create `lib/reactivation.ts`, `lib/reactivation.test.ts`; Modify `lib/types.ts`
(`Lead.reactivationOptOut?: boolean`, тип `Reactivation`), `lib/db.ts` (поле в `LeadDoc`, `toLead`, `updateLead`).

**Produces:**
- `type ReactivationStatus = "draft" | "skipped" | "sending" | "sent" | "stale"`
- `interface Reactivation { id; leadId; status; createdAt; text; language?: DialogLanguage; reason; basedOnMessageAt; sentAt?; repliedAt?; stageAtSend?: Stage; aiContinues? }`
- `realMessages(messages): ChatMessage[]` — без служебных пометок «— … —» и недоставленных
- `assessLead(lead, messages, records, now): { eligible: true; warmth: number; silentDays: number } | { eligible: false; why: string }`
- `reactivationStats(records, leadsById): { sent; replied; advanced }`

- [ ] Тесты: не берём `won`/`declined`, отписку, теги `личн|партн|тест|не писать|спам`, чат без
  сообщений пациента, будущий звонок, тишину < 7 (после сметы < 3), две попытки после последнего
  сообщения пациента, попытку моложе 7 дней, уже имеющийся черновик или пропуск на то же состояние
  переписки; после нового сообщения пациента попытки считаются заново; тёплые выше холодных.
- [ ] RED → реализация → GREEN → commit.

### Task 2: черновик

**Files:** Create `lib/reactivation-draft.ts`, `lib/reactivation-draft.test.ts`.

**Produces:**
- `checkDraftText(text): string | null` — причина отказа
- `draftReactivation({ lead, messages, silentDays, attempt, now }): Promise<{ action: "write"; text; language; reason } | { action: "skip"; reason }>`; ошибки ИИ пробрасываются

- [ ] Тесты: цена (`$4500`, `3000 долларов`, `5 000 usd`), ссылка, арабская графика, пустое и > 350
  символов → `skip` с причиной; не JSON → `skip`; `action: "skip"` от модели; точка в конце снята;
  в запрос идут даты и последние 30 сообщений, расшифровки голосовых.
- [ ] RED → реализация (`generateWithFallback`, JSON-схема, `keepGenerationConfig`) → GREEN → commit.

### Task 3: хранение и действия

**Files:** Create `lib/reactivation-store.ts`, `lib/reactivation-service.ts`, `lib/reactivation-service.test.ts`.

**Produces:**
- store: `listReactivations()`, `insertReactivation(rec)`, `patchReactivation(id, patch)`,
  `claimDraft(id): Promise<Reactivation | null>` (атомарно `draft → sending`), `getMessagesByLeadIds(ids)`
- `generateBatch(now?): { created; skipped; done: boolean; error?: string }`
- `sendReactivation(id, { text, aiContinues }, now?): { ok: true } | { ok: false; status: number; error: string }`
- `dismissForever(leadId)`, `restoreLead(leadId)`, `getBoard(now?)`, `handlePatientReply(lead)`

- [ ] Тесты: порция 3; дневные лимиты; ошибка ИИ; отправка пишет сообщение `ai` до отправки,
  меняет `aiPaused` по `aiContinues`; вне окна, пауза 45 с, лимит 15, устаревший черновик, двойное
  нажатие, недоставка; ответ пациента ставит `repliedAt` и уведомляет один раз.
- [ ] RED → реализация (`withKeyLock("reactivation-send")`) → GREEN → commit.

### Task 4: маршруты, вебхук, Telegram

**Files:** Create `app/api/reactivation/route.ts` (GET доска, POST порция),
`app/api/reactivation/[id]/route.ts` (POST `send|optout|restore`); Modify
`app/api/whatsapp-webhook/route.ts`, `lib/telegram-alerts.ts` (вид `reactivation_reply`) и их тесты.

- [ ] Тесты: входящее сообщение вызывает `handlePatientReply`, его сбой не ломает вебхук; текст уведомления.
- [ ] RED → реализация → GREEN → commit.

### Task 5: экран

**Files:** Create `app/dashboard/reactivation/page.tsx`,
`components/reactivation/reactivation-board.tsx`; Modify `components/layout/nav-items.ts`
(«Возврат» после «Касаний»).

- [ ] Тест навигации → реализация → `tsc --noEmit`, `next build`, снимок экрана на выдуманных данных → commit.
