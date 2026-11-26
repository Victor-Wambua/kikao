import { describe, expect, it } from 'vitest';
import { ulid } from '@kikao/protocol';
import { Repo } from '../../packages/server/src/db.ts';
import { TokenBucket, BucketMap } from '../../packages/server/src/ratelimit.ts';
import { signToken, verifyToken } from '../../packages/server/src/auth.ts';

function setup() {
  const repo = new Repo(':memory:');
  const alice = repo.getOrCreateUser('Alice Wanjiru')?.user;
  const brian = repo.getOrCreateUser('Brian Otieno')?.user;
  if (!alice || !brian) throw new Error('setup failed');
  const general = repo.listChannels(alice.id).find((c) => c.name === 'general');
  if (!general) throw new Error('no general');
  repo.addMember(general.id, brian.id);
  return { repo, alice, brian, room: general.id };
}

describe('Repo.appendMessage', () => {
  it('assigns strictly increasing, gap-free seqs per room', () => {
    const { repo, alice, room } = setup();
    const seqs = Array.from({ length: 25 }, (_, i) => {
      const r = repo.appendMessage(room, alice.id, ulid(), `m${i}`);
      if (!r.ok) throw new Error('append failed');
      return r.seq;
    });
    expect(seqs).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it('keeps independent counters per room', () => {
    const { repo, alice, room } = setup();
    const random = repo.listChannels(alice.id).find((c) => c.name === 'random');
    if (!random) throw new Error('no random');
    repo.addMember(random.id, alice.id);
    repo.appendMessage(room, alice.id, ulid(), 'a');
    repo.appendMessage(room, alice.id, ulid(), 'b');
    const r = repo.appendMessage(random.id, alice.id, ulid(), 'c');
    expect(r).toMatchObject({ ok: true, seq: 1 });
  });

  it('is idempotent: the same key returns the original seq and stores nothing new', () => {
    const { repo, alice, room } = setup();
    const key = ulid();
    const first = repo.appendMessage(room, alice.id, key, 'hello');
    repo.appendMessage(room, alice.id, ulid(), 'in between');
    const again = repo.appendMessage(room, alice.id, key, 'hello');
    expect(first).toMatchObject({ ok: true, seq: 1, dup: false });
    expect(again).toMatchObject({ ok: true, seq: 1, dup: true });
    expect(repo.messageCount(room)).toBe(2);
    expect(repo.head(room)).toBe(2);
  });

  it('scopes keys to the author, so two people cannot collide or hijack a key', () => {
    const { repo, alice, brian, room } = setup();
    const key = ulid();
    expect(repo.appendMessage(room, alice.id, key, 'a')).toMatchObject({ ok: true, dup: false });
    expect(repo.appendMessage(room, brian.id, key, 'b')).toMatchObject({ ok: true, dup: false });
  });

  it('refuses to reuse a key in a different room', () => {
    const { repo, alice, room } = setup();
    const random = repo.listChannels(alice.id).find((c) => c.name === 'random');
    if (!random) throw new Error('no random');
    repo.addMember(random.id, alice.id);
    const key = ulid();
    repo.appendMessage(room, alice.id, key, 'x');
    expect(repo.appendMessage(random.id, alice.id, key, 'x')).toEqual({
      ok: false,
      code: 'key_reuse',
    });
  });

  it('refuses non-members', () => {
    const { repo, alice } = setup();
    const outsider = repo.getOrCreateUser('Outsider')?.user;
    const dm = repo.findOrCreateDm(alice.id, alice.id);
    expect(repo.appendMessage(dm, outsider?.id ?? '', ulid(), 'x')).toEqual({
      ok: false,
      code: 'forbidden',
    });
  });

  it('refuses a message whose predecessor has not arrived (ordering guard)', () => {
    const { repo, alice, room } = setup();
    const first = ulid();
    const second = ulid();
    expect(repo.appendMessage(room, alice.id, second, 'two', first)).toEqual({
      ok: false,
      code: 'gap',
    });
    repo.appendMessage(room, alice.id, first, 'one');
    expect(repo.appendMessage(room, alice.id, second, 'two', first)).toMatchObject({
      ok: true,
      seq: 2,
    });
    expect(repo.messagesAfter(room, 0, 10).map((m) => m.body)).toEqual(['one', 'two']);
  });
});

describe('Repo replay and history', () => {
  it('returns messages after a cursor, a tail, and older pages', () => {
    const { repo, alice, room } = setup();
    for (let i = 1; i <= 30; i++) repo.appendMessage(room, alice.id, ulid(), `m${i}`);
    expect(repo.messagesAfter(room, 27, 10).map((m) => m.seq)).toEqual([28, 29, 30]);
    expect(repo.tail(room, 3).map((m) => m.seq)).toEqual([28, 29, 30]);
    const older = repo.messagesBefore(room, 11, 5);
    expect(older.msgs.map((m) => m.seq)).toEqual([6, 7, 8, 9, 10]);
    expect(older.more).toBe(true);
    expect(repo.messagesBefore(room, 4, 5)).toMatchObject({ more: false });
  });
});

describe('Repo cursors', () => {
  it('only move forward, never past the head, and read implies delivered', () => {
    const { repo, alice, brian, room } = setup();
    for (let i = 0; i < 10; i++) repo.appendMessage(room, alice.id, ulid(), `m${i}`);
    expect(repo.advanceCursors(room, brian.id, 6, undefined)).toMatchObject({
      changed: true,
      delivered: 6,
      read: 0,
    });
    expect(repo.advanceCursors(room, brian.id, 3, undefined).changed).toBe(false);
    expect(repo.advanceCursors(room, brian.id, undefined, 8)).toMatchObject({
      changed: true,
      delivered: 8,
      read: 8,
    });
    expect(repo.advanceCursors(room, brian.id, 999, 999)).toMatchObject({
      delivered: 10,
      read: 10,
    });
  });

  it('finds only the authors whose messages a cursor newly covers', () => {
    const { repo, alice, brian, room } = setup();
    repo.appendMessage(room, alice.id, ulid(), 'a1');
    repo.appendMessage(room, brian.id, ulid(), 'b1');
    expect(repo.authorsInRange(room, 0, 2, brian.id)).toEqual([alice.id]);
    expect(repo.authorsInRange(room, 1, 2, brian.id)).toEqual([]);
  });

  it('does not report a new member as having received older messages', () => {
    const { repo, alice, room } = setup();
    for (let i = 0; i < 5; i++) repo.appendMessage(room, alice.id, ulid(), `m${i}`);
    const late = repo.getOrCreateUser('Late Joiner')?.user;
    if (!late) throw new Error('no user');
    const info = repo.roomInfo(room, late.id);
    // Their own unread starts after the point they joined...
    expect(info?.read).toBe(5);
    // ...but they have not "delivered" anything yet, so senders are not told otherwise.
    const aliceView = repo.roomInfo(room, alice.id);
    expect(aliceView?.peers.find((p) => p.u === late.id)).toMatchObject({ d: 0, r: 0 });
  });
});

describe('users and rooms', () => {
  it('normalises display names and maps the same name to the same user', () => {
    const repo = new Repo(':memory:');
    const a = repo.getOrCreateUser('  Wanjiru   K. ');
    const b = repo.getOrCreateUser('wanjiru k.');
    expect(a?.created).toBe(true);
    expect(b?.created).toBe(false);
    expect(b?.user.id).toBe(a?.user.id);
  });

  it('rejects names that are empty, too long or contain markup', () => {
    const repo = new Repo(':memory:');
    for (const bad of ['', '   ', 'x'.repeat(33), '<script>', 'a/b', '-lead']) {
      expect(repo.getOrCreateUser(bad)).toBeNull();
    }
  });

  it('creates a DM once per pair regardless of order', () => {
    const { repo, alice, brian } = setup();
    expect(repo.findOrCreateDm(alice.id, brian.id)).toBe(repo.findOrCreateDm(brian.id, alice.id));
  });

  it('survives a reopen: sequence numbers and messages are durable', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'kikao-'));
    try {
      const path = join(dir, 'k.db');
      const a = new Repo(path);
      const u = a.getOrCreateUser('Durable')?.user;
      const room = a.listChannels(u?.id ?? '')[0]?.id ?? '';
      a.appendMessage(room, u?.id ?? '', ulid(), 'one');
      a.close();
      const b = new Repo(path);
      const r = b.appendMessage(room, u?.id ?? '', ulid(), 'two');
      expect(r).toMatchObject({ ok: true, seq: 2 });
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('token bucket', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let t = 0;
    const b = new TokenBucket(3, 1, () => t);
    expect([b.take(), b.take(), b.take()]).toEqual([0, 0, 0]);
    expect(b.take()).toBe(1000);
    t += 1000;
    expect(b.take()).toBe(0);
    t += 10_000;
    expect([b.take(), b.take(), b.take(), b.take()]).toEqual([0, 0, 0, 1000]);
  });

  it('keeps separate buckets per key', () => {
    const m = new BucketMap(1, 0.1, () => 0);
    expect(m.take('a')).toBe(0);
    expect(m.take('a')).toBeGreaterThan(0);
    expect(m.take('b')).toBe(0);
  });
});

describe('session tokens', () => {
  const user = { id: 'u1', name: 'Alice' };

  it('round-trips', () => {
    const t = signToken('secret', user, 1_000_000);
    expect(verifyToken('secret', t, 1_000_000)).toMatchObject({ uid: 'u1', name: 'Alice' });
  });

  it('rejects a tampered payload, a wrong secret and garbage', () => {
    const t = signToken('secret', user, 1_000_000);
    const [v, payload, sig] = t.split('.') as [string, string, string];
    const forged = Buffer.from(
      JSON.stringify({ uid: 'u2', name: 'Mallory', iat: 0, exp: 9e9 }),
    ).toString('base64url');
    expect(verifyToken('secret', `${v}.${forged}.${sig}`, 1_000_000)).toBeNull();
    expect(verifyToken('other', t, 1_000_000)).toBeNull();
    expect(verifyToken('secret', `${v}.${payload}.`, 1_000_000)).toBeNull();
    expect(verifyToken('secret', 'nonsense', 1_000_000)).toBeNull();
  });

  it('expires', () => {
    const t = signToken('secret', user, 1_000_000, 60);
    expect(verifyToken('secret', t, 1_000_000 + 59_000)).not.toBeNull();
    expect(verifyToken('secret', t, 1_000_000 + 61_000)).toBeNull();
  });
});
