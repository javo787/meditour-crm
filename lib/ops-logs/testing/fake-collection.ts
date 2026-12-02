// Мини-замена коллекции MongoDB для тестов журнала: ровно те операции и операторы фильтра,
// которыми пользуется store.ts. Настоящая база в тестах недоступна (бинарник Mongo не скачать),
// поэтому поведение здесь описано явно и сверено с тем, как их понимает драйвер.

import type { LogDoc } from "../store";

type Doc = LogDoc;

interface Filter {
  source?: string;
  level?: { $in: string[] };
  msg?: { $regex: string; $options?: string };
  _id?: { $lt?: string; $gt?: string; $lte?: string };
}

function matches(doc: Doc, filter: Filter): boolean {
  if (filter.source !== undefined && doc.source !== filter.source) return false;
  if (filter.level && !filter.level.$in.includes(doc.level)) return false;
  if (filter.msg && !new RegExp(filter.msg.$regex, filter.msg.$options).test(doc.msg)) return false;
  const id = filter._id;
  if (id) {
    if (id.$lt !== undefined && !(doc._id < id.$lt)) return false;
    if (id.$gt !== undefined && !(doc._id > id.$gt)) return false;
    if (id.$lte !== undefined && !(doc._id <= id.$lte)) return false;
  }
  return true;
}

class Cursor {
  private direction = -1;
  private skipCount = 0;
  private limitCount = Infinity;

  constructor(private readonly docs: Doc[]) {}

  sort(spec: { _id: 1 | -1 }) {
    this.direction = spec._id;
    return this;
  }
  skip(n: number) {
    this.skipCount = n;
    return this;
  }
  limit(n: number) {
    this.limitCount = n;
    return this;
  }
  maxTimeMS() {
    return this;
  }
  async toArray(): Promise<Doc[]> {
    const sorted = [...this.docs].sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0) * this.direction);
    return sorted.slice(this.skipCount, this.skipCount + this.limitCount);
  }
}

export class FakeCollection {
  readonly docs = new Map<string, Doc>();
  readonly indexes: { spec: Record<string, number>; options: Record<string, unknown> }[] = [];
  readonly dropped: string[] = [];
  /** Если задана, createIndex падает с этой ошибкой (по одному разу на элемент). */
  indexErrors: unknown[] = [];
  /** Если задана, insertMany падает с этой ошибкой. */
  insertError: unknown = null;
  insertCalls = 0;

  async createIndex(spec: Record<string, number>, options: Record<string, unknown>) {
    const failure = this.indexErrors.shift();
    if (failure) throw failure;
    this.indexes.push({ spec, options });
    return String(options.name ?? "");
  }

  async dropIndex(name: string) {
    this.dropped.push(name);
  }

  async insertMany(docs: Doc[], _options?: { ordered?: boolean }) {
    this.insertCalls += 1;
    if (this.insertError) throw this.insertError;
    let insertedCount = 0;
    const writeErrors: { code: number }[] = [];
    for (const doc of docs) {
      if (this.docs.has(doc._id)) {
        writeErrors.push({ code: 11000 });
      } else {
        this.docs.set(doc._id, doc);
        insertedCount += 1;
      }
    }
    if (writeErrors.length > 0) {
      // Так выглядит MongoBulkWriteError драйвера 6.x: код первой ошибки, список ошибок и результат.
      throw Object.assign(new Error("E11000 duplicate key error"), {
        code: 11000,
        writeErrors,
        result: { insertedCount },
      });
    }
    return { insertedCount };
  }

  find(filter: Filter = {}, _options?: unknown) {
    return new Cursor([...this.docs.values()].filter((doc) => matches(doc, filter)));
  }

  async deleteMany(filter: Filter) {
    let deletedCount = 0;
    for (const doc of [...this.docs.values()]) {
      if (matches(doc, filter)) {
        this.docs.delete(doc._id);
        deletedCount += 1;
      }
    }
    return { deletedCount };
  }
}
