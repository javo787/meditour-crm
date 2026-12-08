// Буфер входящих сообщений пациента: несколько сообщений подряд склеиваются в
// одну пачку, а на пачку — один ответ ИИ.
//
// Что здесь гарантируется (раньше не гарантировалось, и бот отвечал дважды —
// двумя приветствиями и повторным вопросом про диагноз):
//  1. По одному лиду ответ готовится строго по очереди. Следующая пачка берётся
//     из буфера только когда предыдущая закончила (и генерацию, и отправку),
//     поэтому вторая обработка всегда видит в истории всё, что сказала первая.
//  2. Если пока ИИ готовил ответ пациент написал ещё — готовый ответ не
//     отправляется, а его сообщения возвращаются в начало новой пачки: ответ
//     будет один и на всё сразу (см. supersede). Чтобы пациент, который пишет
//     без остановки, не остался совсем без ответа, отменять можно не больше
//     maxSupersedes раз подряд.
//
// Состояние живёт в памяти процесса: сервис работает одним Node-процессом
// (WEB_CONCURRENCY=1, см. lib/mongodb.ts). При нескольких экземплярах очередь и
// буфер придётся вынести в общее хранилище.

import { withKeyLock } from "./keyed-lock";

export interface ReplyBatch<T> {
  leadId: string;
  phone: string;
  items: T[];
  /** Сколько раз ответ на эти сообщения уже отменяли из-за новых. */
  supersedes: number;
}

interface PendingBatch<T> {
  phone: string;
  items: T[];
  supersedes: number;
  timer: ReturnType<typeof setTimeout>;
  /** Тишина выдержана, пачка стоит в очереди лида и ждёт своей очереди. */
  queued: boolean;
}

export interface ReplyBatcherOptions<T> {
  /** Сколько ждать тишины после последнего сообщения, мс. */
  debounceMs: number;
  /** Сколько раз подряд можно отменить готовый ответ ради новых сообщений. По умолчанию 2. */
  maxSupersedes?: number;
  /** Обработка пачки. Вызывается под очередью лида: две пачки одного лида не идут одновременно. */
  handle: (batch: ReplyBatch<T>) => Promise<void>;
  /** Сюда попадает необработанная ошибка handle — иначе она потерялась бы в таймере. */
  onError?: (leadId: string, err: unknown) => void;
}

export const DEFAULT_MAX_SUPERSEDES = 2;

export class ReplyBatcher<T> {
  private readonly pending = new Map<string, PendingBatch<T>>();
  private readonly debounceMs: number;
  private readonly maxSupersedes: number;
  private readonly handle: (batch: ReplyBatch<T>) => Promise<void>;
  private readonly onError?: (leadId: string, err: unknown) => void;

  constructor(options: ReplyBatcherOptions<T>) {
    this.debounceMs = options.debounceMs;
    this.maxSupersedes = options.maxSupersedes ?? DEFAULT_MAX_SUPERSEDES;
    this.handle = options.handle;
    this.onError = options.onError;
  }

  /** Добавляет сообщение в пачку лида и (пере)запускает ожидание тишины. Возвращает, сколько сообщений в пачке. */
  push(leadId: string, phone: string, item: T): number {
    const existing = this.pending.get(leadId);
    if (existing) {
      existing.items.push(item);
      existing.phone = phone;
      // Пачка, уже вставшая в очередь, не ждёт заново: новое сообщение просто
      // попадёт в неё, пока она не началась.
      if (!existing.queued) {
        clearTimeout(existing.timer);
        existing.timer = this.arm(leadId);
      }
      return existing.items.length;
    }

    this.pending.set(leadId, {
      phone,
      items: [item],
      supersedes: 0,
      timer: this.arm(leadId),
      queued: false,
    });
    return 1;
  }

  /** Есть ли у лида необработанные сообщения (ещё не взятые в работу). */
  hasPending(leadId: string): boolean {
    return this.pending.has(leadId);
  }

  /**
   * Вызывается обработчиком перед отправкой ответа. Если пациент уже написал
   * следующее сообщение, возвращает сообщения этой пачки в начало новой (чтобы
   * порядок остался прежним) и отвечает true — тогда отправлять ничего не
   * нужно, ответ даст следующая пачка. Если новых сообщений нет или лимит
   * отмен исчерпан — false: ответ нужно отправлять как обычно.
   */
  supersede(batch: ReplyBatch<T>): boolean {
    if (batch.supersedes >= this.maxSupersedes) return false;
    const next = this.pending.get(batch.leadId);
    if (!next) return false;
    next.items = [...batch.items, ...next.items];
    next.supersedes = Math.max(next.supersedes, batch.supersedes + 1);
    return true;
  }

  private arm(leadId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.enqueue(leadId), this.debounceMs);
  }

  private enqueue(leadId: string): void {
    const pending = this.pending.get(leadId);
    if (!pending || pending.queued) return;
    pending.queued = true;

    // Пачку берём из буфера только внутри очереди, когда до неё дошла очередь:
    // пока предыдущая обработка идёт, новые сообщения продолжают копиться в
    // этой же пачке, а предыдущая может вернуть в неё свои (supersede).
    void withKeyLock(`reply:${leadId}`, async () => {
      const taken = this.pending.get(leadId);
      if (!taken) return;
      this.pending.delete(leadId);
      await this.handle({
        leadId,
        phone: taken.phone,
        items: taken.items,
        supersedes: taken.supersedes,
      });
    }).catch((err) => {
      this.onError?.(leadId, err);
    });
  }
}

/**
 * Переписка до пачки: всё, что было сказано раньше сообщений пачки. Сами
 * сообщения пачки модель получает отдельно (с фото и голосовыми), поэтому из
 * контекста их нужно убрать, иначе пациент «скажет» их дважды.
 *
 * Сообщения ищутся по id, а не отрезаются «последние N с конца»: пока ответ
 * готовился, в историю могли добавиться более новые сообщения пациента или
 * реплики бота. Если ни одного сообщения пачки в истории не нашлось — запасной
 * вариант: отрезать столько же сообщений с конца.
 */
export function contextBeforeBatch<M extends { id: string }>(history: M[], items: Array<{ messageId?: string }>): M[] {
  const ids = new Set(items.flatMap((item) => (item.messageId ? [item.messageId] : [])));
  const first = ids.size > 0 ? history.findIndex((message) => ids.has(message.id)) : -1;
  if (first >= 0) return history.slice(0, first);
  return items.length > 0 ? history.slice(0, -items.length) : history;
}
