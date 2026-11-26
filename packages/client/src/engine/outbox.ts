import type { NackCode } from '@kikao/protocol';
import type { OutboxEntry } from './types.ts';

export interface OutboxConfig {
  /** How long to wait for an ack before resending the same key. Doubles per attempt. */
  ackTimeoutMs: number;
  maxAckTimeoutMs: number;
  /** Unacknowledged sends allowed at once. Keeps a reconnect burst under the server's rate limit. */
  maxInFlight: number;
}

/** Never resend the same message more often than this, however many nacks ask for it. */
const RESEND_FLOOR_MS = 100;

export const DEFAULT_OUTBOX: OutboxConfig = {
  ackTimeoutMs: 5_000,
  maxAckTimeoutMs: 30_000,
  maxInFlight: 8,
};

export interface OutboxItem {
  entry: OutboxEntry;
  /** Sends on the current connection; drives the ack-timeout backoff. */
  attempts: number;
  /** Has this message ever been put on the wire? Used to count resends. */
  everSent: boolean;
  inFlightUntil: number;
  /** When it was last put on the wire. */
  sentAt: number;
  /** Earliest time to try again after a nack that said "later". */
  nextAt: number;
  /** The server stored it (ack received) but the local log has not caught up yet. */
  acked: { seq: number; ts: number } | null;
}

export interface Due {
  item: OutboxItem;
  /** Key of my previous still-unacknowledged message in the same room. */
  prev?: string;
  isResend: boolean;
}

/**
 * The retry logic of the outbox, free of I/O. The engine persists entries and writes frames;
 * this class decides *what is due when*.
 *
 * Messages are only ever removed once acknowledged (or reconciled from a replay), so a message
 * that has been typed is never lost to a crash, a reload or a dead connection. Retrying the same
 * idempotency key is always safe because the server deduplicates on it.
 */
export class Outbox {
  private items: OutboxItem[] = [];

  constructor(private readonly cfg: OutboxConfig = DEFAULT_OUTBOX) {}

  load(entries: OutboxEntry[]): void {
    this.items = entries
      .map((entry) => this.fresh(entry))
      .sort((a, b) => a.entry.key.localeCompare(b.entry.key));
  }

  private fresh(entry: OutboxEntry): OutboxItem {
    return {
      entry,
      attempts: 0,
      everSent: false,
      inFlightUntil: 0,
      sentAt: 0,
      nextAt: 0,
      acked: null,
    };
  }

  add(entry: OutboxEntry): OutboxItem {
    const item = this.fresh(entry);
    this.items.push(item);
    // Keys are ULIDs: lexical order is creation order.
    this.items.sort((a, b) => a.entry.key.localeCompare(b.entry.key));
    return item;
  }

  get(key: string): OutboxItem | undefined {
    return this.items.find((i) => i.entry.key === key);
  }

  remove(key: string): OutboxItem | undefined {
    const i = this.items.findIndex((x) => x.entry.key === key);
    if (i < 0) return undefined;
    return this.items.splice(i, 1)[0];
  }

  all(): readonly OutboxItem[] {
    return this.items;
  }

  forRoom(room: string): OutboxItem[] {
    return this.items.filter((i) => i.entry.room === room);
  }

  /** Items still waiting for the server to store them. */
  get unsent(): number {
    return this.items.filter((i) => i.entry.state === 'pending' && !i.acked).length;
  }

  /** A fresh connection: nothing is in flight any more, everything unacked is due. */
  onConnect(): void {
    for (const i of this.items) {
      i.attempts = 0;
      i.inFlightUntil = 0;
      i.nextAt = 0;
    }
  }

  onAck(key: string, seq: number, ts: number): OutboxItem | undefined {
    const item = this.get(key);
    if (item) {
      item.acked = { seq, ts };
      item.inFlightUntil = 0;
    }
    return item;
  }

  /** Returns what became of the item: retry later, or failed for good. */
  onNack(
    key: string,
    code: NackCode,
    retryMs: number | undefined,
    now: number,
  ): 'retry' | 'failed' | 'unknown' {
    const item = this.get(key);
    if (!item) return 'unknown';
    if (code === 'rate_limited' || code === 'gap') {
      // Not the message's fault: wait and try again without burning an attempt.
      item.attempts = Math.max(0, item.attempts - 1);
      item.inFlightUntil = 0;
      item.nextAt = now + (retryMs ?? 1000);
      if (code === 'gap') this.expediteFor(item, now);
      return 'retry';
    }
    item.entry = { ...item.entry, state: 'failed', failure: code };
    item.inFlightUntil = 0;
    return 'failed';
  }

  /**
   * The server refused `item` because its predecessor never arrived. That predecessor is
   * stuck (lost, or still in transit), so send it again now instead of waiting out its
   * ack timeout. If it was merely late, the duplicate is absorbed by the idempotency key.
   */
  private expediteFor(item: OutboxItem, now: number): void {
    let prev: OutboxItem | undefined;
    for (const i of this.items) {
      if (i === item) break;
      if (i.entry.room === item.entry.room && i.entry.state === 'pending' && !i.acked) prev = i;
    }
    if (prev && now - prev.sentAt >= RESEND_FLOOR_MS) {
      prev.inFlightUntil = 0;
      prev.nextAt = 0;
    }
  }

  /** Items to put on the wire right now. Marks them in flight. */
  due(now: number): Due[] {
    return this.scan(now, true);
  }

  /** Would `due` return anything? Does not change state. */
  hasDue(now: number): boolean {
    return this.scan(now, false).length > 0;
  }

  private scan(now: number, commit: boolean): Due[] {
    const out: Due[] = [];
    const lastUnacked = new Map<string, string>();
    let inFlight = this.items.filter(
      (i) => i.entry.state === 'pending' && !i.acked && i.inFlightUntil > now,
    ).length;
    for (const item of this.items) {
      if (item.entry.state !== 'pending' || item.acked) continue;
      const prev = lastUnacked.get(item.entry.room);
      lastUnacked.set(item.entry.room, item.entry.key);
      if (item.inFlightUntil > now || item.nextAt > now) continue;
      if (inFlight >= this.cfg.maxInFlight) continue;
      inFlight++;
      const isResend = item.everSent;
      if (commit) {
        const wait = Math.min(
          this.cfg.ackTimeoutMs * Math.pow(2, item.attempts),
          this.cfg.maxAckTimeoutMs,
        );
        item.attempts++;
        item.sentAt = now;
        item.inFlightUntil = now + wait;
        item.everSent = true;
      }
      out.push({ item, isResend, ...(prev ? { prev } : {}) });
    }
    return out;
  }

  /** When something will next need attention (an ack timeout or a delayed retry), or null. */
  nextWake(now: number): number | null {
    let best: number | null = null;
    for (const i of this.items) {
      if (i.entry.state !== 'pending' || i.acked) continue;
      const at = i.inFlightUntil > now ? i.inFlightUntil : i.nextAt > now ? i.nextAt : null;
      if (at !== null && (best === null || at < best)) best = at;
    }
    return best;
  }
}
