import { describe, expect, it } from 'vitest';
import { RoomLog } from '@kikao/client';
import { BOB, ME, msg } from '../helpers/fake-net.ts';

const seqs = (log: RoomLog) => log.messages.map((m) => m.seq);

describe('RoomLog ordering', () => {
  it('applies in-order messages', () => {
    const log = new RoomLog();
    expect(log.applyLive(msg(1, BOB, 'a')).kind).toBe('applied');
    expect(log.applyLive(msg(2, BOB, 'b')).kind).toBe('applied');
    expect(seqs(log)).toEqual([1, 2]);
    expect(log.lastSeq).toBe(2);
  });

  it('holds a message that arrives early and releases it when the hole is filled', () => {
    const log = new RoomLog();
    log.applyLive(msg(1, BOB, 'a'));
    expect(log.applyLive(msg(3, BOB, 'c')).kind).toBe('buffered');
    expect(log.hasGap).toBe(true);
    expect(seqs(log)).toEqual([1]);
    const filled = log.applyLive(msg(2, BOB, 'b'));
    expect(filled.applied.map((m) => m.seq)).toEqual([2, 3]);
    expect(seqs(log)).toEqual([1, 2, 3]);
    expect(log.hasGap).toBe(false);
  });

  it('puts any arrival order back into server order', () => {
    const order = [5, 2, 9, 1, 4, 3, 8, 6, 7, 10];
    const log = new RoomLog();
    for (const s of order) log.applyLive(msg(s, BOB, `m${s}`));
    expect(seqs(log)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('ignores duplicates: replays and retries are idempotent', () => {
    const log = new RoomLog();
    log.applyLive(msg(1, BOB, 'a'));
    log.applyLive(msg(2, BOB, 'b'));
    expect(log.applyLive(msg(2, BOB, 'b')).kind).toBe('duplicate');
    expect(log.applyLive(msg(1, BOB, 'a')).kind).toBe('duplicate');
    expect(seqs(log)).toEqual([1, 2]);
  });

  it('applies a replay page that overlaps what it already has', () => {
    const log = new RoomLog([msg(1, BOB, 'a'), msg(2, BOB, 'b')]);
    const r = log.applyReplay({
      t: 'msgs',
      room: 'r1',
      base: 1,
      msgs: [msg(2, BOB, 'b'), msg(3, ME, 'c')],
      more: false,
    });
    expect(r.applied.map((m) => m.seq)).toEqual([3]);
    expect(seqs(log)).toEqual([1, 2, 3]);
  });

  it('a reset replay replaces the cached log and restarts from its base', () => {
    const log = new RoomLog([msg(1, BOB, 'old'), msg(2, BOB, 'old')]);
    const r = log.applyReplay({
      t: 'msgs',
      room: 'r1',
      base: 998,
      msgs: [msg(999, BOB, 'x'), msg(1000, BOB, 'y')],
      more: false,
      reset: true,
    });
    expect(r.reset).toBe(true);
    expect(seqs(log)).toEqual([999, 1000]);
    expect(log.lastSeq).toBe(1000);
    expect(log.oldest).toBe(999);
  });

  it('prepends older history without moving lastSeq or duplicating', () => {
    const log = new RoomLog([msg(10, BOB, 'j'), msg(11, BOB, 'k')]);
    const fresh = log.applyHistory([msg(8, BOB, 'h'), msg(9, BOB, 'i'), msg(10, BOB, 'j')]);
    expect(fresh.map((m) => m.seq)).toEqual([8, 9]);
    expect(seqs(log)).toEqual([8, 9, 10, 11]);
    expect(log.lastSeq).toBe(11);
  });

  it('survives a flood of far-ahead messages without growing without bound', () => {
    const log = new RoomLog();
    for (let s = 10; s < 2000; s++) log.applyLive(msg(s, BOB, 'x'));
    expect(log.messages).toHaveLength(0);
    expect(log.lastSeq).toBe(0);
  });
});
