import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  backoffCeiling,
  backoffDelay,
  createUlidGenerator,
  decodeUlidTime,
  isUlid,
  parseClientFrame,
  parseServerFrame,
  DEFAULT_BACKOFF,
} from '@kikao/protocol';

const seqRandom = (): ((n: number) => Uint8Array) => {
  let c = 0;
  return (n) => Uint8Array.from({ length: n }, () => (c++ * 7) % 256);
};

describe('ulid', () => {
  it('produces 26-character Crockford base32 ids', () => {
    const next = createUlidGenerator(() => 1_700_000_000_000, seqRandom());
    const id = next();
    expect(id).toHaveLength(26);
    expect(isUlid(id)).toBe(true);
  });

  it('encodes the timestamp so ids sort by creation time', () => {
    let t = 1_700_000_000_000;
    const next = createUlidGenerator(() => t, seqRandom());
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      ids.push(next());
      t += i % 3; // often the same millisecond, sometimes later
    }
    expect([...ids].sort()).toEqual(ids);
    expect(decodeUlidTime(ids[0] as string)).toBe(1_700_000_000_000);
  });

  it('stays strictly increasing within one millisecond and when the clock steps back', () => {
    let t = 5_000;
    const next = createUlidGenerator(() => t, seqRandom());
    const a = next();
    const b = next();
    t = 4_000; // clock went backwards
    const c = next();
    expect(a < b && b < c).toBe(true);
  });

  it('never repeats over many ids', () => {
    const next = createUlidGenerator();
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) seen.add(next());
    expect(seen.size).toBe(20_000);
  });

  it('rejects things that are not ULIDs', () => {
    for (const bad of ['', 'abc', 'U'.repeat(26), '0'.repeat(25), '8'.repeat(26), 42, null]) {
      expect(isUlid(bad)).toBe(false);
    }
  });
});

describe('backoff schedule', () => {
  it('doubles from the base and is capped', () => {
    const ceilings = [0, 1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => backoffCeiling(n));
    expect(ceilings).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
  });

  it('keeps the jittered delay between half the ceiling and the ceiling', () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const ceiling = backoffCeiling(attempt);
      expect(backoffDelay(attempt, DEFAULT_BACKOFF, () => 0)).toBe(Math.floor(ceiling / 2));
      expect(backoffDelay(attempt, DEFAULT_BACKOFF, () => 0.999999)).toBeLessThanOrEqual(ceiling);
      for (let i = 0; i < 50; i++) {
        const d = backoffDelay(attempt);
        expect(d).toBeGreaterThanOrEqual(Math.floor(ceiling / 2));
        expect(d).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('spreads a crowd of clients instead of synchronising them', () => {
    const delays = new Set(Array.from({ length: 200 }, () => backoffDelay(5)));
    expect(delays.size).toBeGreaterThan(100);
  });
});

describe('client frame validation', () => {
  const ok = (f: unknown) => parseClientFrame(JSON.stringify(f));
  const key = '01HZX3W5T9Q8R7P6N5M4K3J2H1';

  it('accepts well-formed frames', () => {
    expect(ok({ t: 'hello', v: 1, token: 'x', rooms: { r1: 3 } }).ok).toBe(true);
    expect(ok({ t: 'send', room: 'r1', key, body: 'hi' }).ok).toBe(true);
    expect(ok({ t: 'send', room: 'r1', key, body: 'hi', prev: key }).ok).toBe(true);
    expect(ok({ t: 'read', room: 'r1', upTo: 4 }).ok).toBe(true);
    expect(ok({ t: 'typing', room: 'r1', on: true }).ok).toBe(true);
    expect(ok({ t: 'ping', n: 1 }).ok).toBe(true);
  });

  it('rejects malformed frames without throwing', () => {
    const bad: unknown[] = [
      'not json at all',
      { t: 'send', room: 'r1', key: 'short', body: 'hi' },
      { t: 'send', room: 'r1', key, body: 5 },
      { t: 'send', room: '../etc', key, body: 'x' },
      { t: 'hello', v: 2, token: 'x', rooms: {} },
      { t: 'hello', v: 1, token: 'x', rooms: { r1: -1 } },
      { t: 'read', room: 'r1', upTo: 1.5 },
      { t: 'nope' },
      [1, 2],
      null,
    ];
    for (const f of bad) {
      const r = typeof f === 'string' ? parseClientFrame(f) : ok(f);
      expect(r.ok).toBe(false);
    }
  });

  it('rejects oversized frames before parsing them', () => {
    const r = parseClientFrame(
      JSON.stringify({ t: 'send', body: 'x'.repeat(LIMITS.maxFrameBytes) }),
    );
    expect(r).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('only checks the envelope of server frames', () => {
    expect(parseServerFrame('{"t":"pong","n":1,"heads":{}}').ok).toBe(true);
    expect(parseServerFrame('{"t":"mystery"}').ok).toBe(false);
    expect(parseServerFrame('garbage').ok).toBe(false);
  });
});
