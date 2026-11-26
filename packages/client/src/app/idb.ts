import type { Message } from '@kikao/protocol';
import type { OutboxEntry, Persisted, RoomRecord, Storage } from '../engine/types.ts';

const VERSION = 1;

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * IndexedDB-backed storage. One database per signed-in user, three stores:
 *   rooms    - room records (info + last contiguous seq)
 *   messages - cached log, keyed by [room, seq]
 *   outbox   - messages typed but not yet acknowledged, keyed by idempotency key
 * A room record and its new messages are written in one transaction, so the cached log and
 * `lastSeq` can never disagree after a crash.
 */
export class IdbStorage implements Storage {
  private db: Promise<IDBDatabase>;

  constructor(userId: string) {
    this.db = new Promise((resolve, reject) => {
      const open = indexedDB.open(`kikao:${userId}`, VERSION);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore('rooms', { keyPath: 'id' });
        db.createObjectStore('messages', { keyPath: ['room', 'seq'] });
        db.createObjectStore('outbox', { keyPath: 'key' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error ?? new Error('cannot open IndexedDB'));
    });
  }

  async load(): Promise<Persisted> {
    const db = await this.db;
    const tx = db.transaction(['rooms', 'outbox'], 'readonly');
    const [rooms, outbox] = await Promise.all([
      wrap<RoomRecord[]>(tx.objectStore('rooms').getAll()),
      wrap<OutboxEntry[]>(tx.objectStore('outbox').getAll()),
    ]);
    outbox.sort((a, b) => a.key.localeCompare(b.key));
    return { rooms, outbox };
  }

  async loadMessages(room: string, limit: number): Promise<Message[]> {
    const db = await this.db;
    const store = db.transaction('messages', 'readonly').objectStore('messages');
    const range = IDBKeyRange.bound([room, 0], [room, Number.MAX_SAFE_INTEGER]);
    const out: Message[] = [];
    await new Promise<void>((resolve, reject) => {
      const cur = store.openCursor(range, 'prev');
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || out.length >= limit) return resolve();
        const row = c.value as Message & { room: string };
        out.push({ seq: row.seq, key: row.key, from: row.from, body: row.body, ts: row.ts });
        c.continue();
      };
      cur.onerror = () => reject(cur.error ?? new Error('cursor failed'));
    });
    return out.reverse();
  }

  async commit(record: RoomRecord, msgs: Message[], clear = false): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(['rooms', 'messages'], 'readwrite');
    const messages = tx.objectStore('messages');
    if (clear)
      messages.delete(IDBKeyRange.bound([record.id, 0], [record.id, Number.MAX_SAFE_INTEGER]));
    for (const m of msgs) messages.put({ ...m, room: record.id });
    tx.objectStore('rooms').put(record);
    await done(tx);
  }

  async putOutbox(entry: OutboxEntry): Promise<void> {
    const db = await this.db;
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(entry);
    await done(tx);
  }

  async deleteOutbox(key: string): Promise<void> {
    const db = await this.db;
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').delete(key);
    await done(tx);
  }

  async trim(room: string, keep: number): Promise<void> {
    const db = await this.db;
    const tx = db.transaction('messages', 'readwrite');
    const store = tx.objectStore('messages');
    const range = IDBKeyRange.bound([room, 0], [room, Number.MAX_SAFE_INTEGER]);
    const count = await wrap(store.count(range));
    if (count > keep) {
      await new Promise<void>((resolve, reject) => {
        let left = count - keep;
        const cur = store.openCursor(range);
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c || left-- <= 0) return resolve();
          c.delete();
          c.continue();
        };
        cur.onerror = () => reject(cur.error ?? new Error('trim failed'));
      });
    }
    await done(tx);
  }
}
