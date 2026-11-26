import type { Message } from '@kikao/protocol';
import type { OutboxEntry, Persisted, RoomRecord, Storage } from './types.ts';

/** In-memory Storage: used by tests and as a fallback when IndexedDB is unavailable. */
export class MemoryStorage implements Storage {
  readonly rooms = new Map<string, RoomRecord>();
  readonly messages = new Map<string, Map<number, Message>>();
  readonly outbox = new Map<string, OutboxEntry>();

  load(): Promise<Persisted> {
    return Promise.resolve({
      rooms: structuredClone([...this.rooms.values()]),
      outbox: structuredClone([...this.outbox.values()]).sort((a, b) => a.key.localeCompare(b.key)),
    });
  }

  loadMessages(room: string, limit: number): Promise<Message[]> {
    const all = [...(this.messages.get(room)?.values() ?? [])].sort((a, b) => a.seq - b.seq);
    return Promise.resolve(structuredClone(all.slice(-limit)));
  }

  commit(record: RoomRecord, msgs: Message[], clear = false): Promise<void> {
    this.rooms.set(record.id, structuredClone(record));
    if (clear || !this.messages.has(record.id)) this.messages.set(record.id, new Map());
    const store = this.messages.get(record.id);
    for (const m of msgs) store?.set(m.seq, structuredClone(m));
    return Promise.resolve();
  }

  putOutbox(entry: OutboxEntry): Promise<void> {
    this.outbox.set(entry.key, structuredClone(entry));
    return Promise.resolve();
  }

  deleteOutbox(key: string): Promise<void> {
    this.outbox.delete(key);
    return Promise.resolve();
  }

  trim(room: string, keep: number): Promise<void> {
    const store = this.messages.get(room);
    if (!store) return Promise.resolve();
    const seqs = [...store.keys()].sort((a, b) => a - b);
    for (const s of seqs.slice(0, Math.max(0, seqs.length - keep))) store.delete(s);
    return Promise.resolve();
  }
}
