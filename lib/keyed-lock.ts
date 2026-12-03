// Очередь по ключу: пока выполняется одно действие с ключом, другие действия
// с тем же ключом ждут, а с другими ключами идут параллельно.
//
// Нужна для «найти или создать лида»: фото-альбом приходит из Evolution
// несколькими вебхуками почти в одну миллисекунду, и без очереди каждый из
// них успевал увидеть «лида нет» и завести своего (см. findOrCreateLeadByPhone).
// Сервис работает одним долгоживущим Node-процессом (WEB_CONCURRENCY=1, см.
// lib/mongodb.ts), поэтому очереди в памяти процесса достаточно.

const tails = new Map<string, Promise<void>>();

export async function withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // gate никогда не отклоняется, поэтому и вся цепочка тоже: ошибка одного
  // действия не блокирует следующие.
  const tail = previous.then(() => gate);
  tails.set(key, tail);

  await previous;
  try {
    return await task();
  } finally {
    release();
    // Последний в очереди убирает ключ, чтобы карта не росла от каждого номера.
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** Сколько ключей сейчас занято или ожидает — для тестов и диагностики. */
export function lockedKeyCount(): number {
  return tails.size;
}
