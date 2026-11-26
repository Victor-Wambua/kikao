import type { Message, MsgsFrame } from '@kikao/protocol';

export type ApplyKind = 'applied' | 'duplicate' | 'buffered';

export interface ApplyResult {
  kind: ApplyKind;
  /** Messages that joined the contiguous log because of this call, in seq order. */
  applied: Message[];
}

const MAX_BUFFERED = 500;

/**
 * The ordered, gap-free view of one room.
 *
 * Invariant: `messages` is strictly ascending by seq and contiguous from its first element
 * up to `lastSeq`. Anything that arrives ahead of `lastSeq + 1` waits in `future` until the
 * hole is filled, which is how out-of-order delivery heals itself. Anything at or below
 * `lastSeq` is a duplicate and is ignored, which is how replays and retries stay idempotent.
 */
export class RoomLog {
  private list: Message[] = [];
  private readonly future = new Map<number, Message>();
  lastSeq: number;

  constructor(messages: Message[] = [], lastSeq?: number) {
    this.list = [...messages].sort((a, b) => a.seq - b.seq);
    this.lastSeq = lastSeq ?? this.list[this.list.length - 1]?.seq ?? 0;
  }

  get messages(): readonly Message[] {
    return this.list;
  }

  /** Oldest seq held locally (older history may exist on the server). */
  get oldest(): number {
    return this.list[0]?.seq ?? this.lastSeq + 1;
  }

  /** True while something is buffered ahead of a hole: the caller should ask for a replay. */
  get hasGap(): boolean {
    return this.future.size > 0;
  }

  has(key: string): boolean {
    return this.list.some((m) => m.key === key);
  }

  applyLive(m: Message): ApplyResult {
    if (m.seq <= this.lastSeq) return { kind: 'duplicate', applied: [] };
    if (m.seq > this.lastSeq + 1) {
      if (this.future.size >= MAX_BUFFERED) this.future.clear();
      this.future.set(m.seq, m);
      return { kind: 'buffered', applied: [] };
    }
    const applied: Message[] = [m];
    this.list.push(m);
    this.lastSeq = m.seq;
    this.future.delete(m.seq);
    for (;;) {
      const next = this.future.get(this.lastSeq + 1);
      if (!next) break;
      this.future.delete(next.seq);
      this.list.push(next);
      this.lastSeq = next.seq;
      applied.push(next);
    }
    for (const seq of this.future.keys()) if (seq <= this.lastSeq) this.future.delete(seq);
    return { kind: 'applied', applied };
  }

  /** Apply a server replay page. A `reset` page replaces the log; otherwise it is applied in order. */
  applyReplay(frame: MsgsFrame): { applied: Message[]; reset: boolean } {
    if (frame.reset) {
      this.list = [];
      this.future.clear();
      this.lastSeq = frame.base;
      const applied: Message[] = [];
      for (const m of frame.msgs) applied.push(...this.applyLive(m).applied);
      return { applied, reset: true };
    }
    const applied: Message[] = [];
    for (const m of frame.msgs) applied.push(...this.applyLive(m).applied);
    return { applied, reset: false };
  }

  /** Prepend older messages fetched with `history`. Does not move `lastSeq`. */
  applyHistory(older: Message[]): Message[] {
    const have = new Set(this.list.map((m) => m.seq));
    const fresh = older.filter((m) => !have.has(m.seq) && m.seq < this.oldest);
    if (fresh.length === 0) return [];
    this.list = [...fresh.sort((a, b) => a.seq - b.seq), ...this.list];
    return fresh;
  }
}
