import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatEngine, MemoryStorage } from '@kikao/client';
import type { EngineConfig } from '@kikao/client';
import { BOB, FakeNet, ME, msg, roomInfo, welcome } from '../helpers/fake-net.ts';

let counter = 0;
const newKey = () => `01K${String(++counter).padStart(23, '0')}`;

function make(
  over: Partial<EngineConfig> = {},
  storage = new MemoryStorage(),
  net = new FakeNet(),
) {
  const engine = new ChatEngine({
    url: 'ws://test',
    token: 'tok',
    me: ME,
    storage,
    socketFactory: net.factory,
    newKey,
    random: () => 0,
    cursorDebounceMs: 50,
    outbox: { ackTimeoutMs: 1000, maxAckTimeoutMs: 8000, maxInFlight: 8 },
    ...over,
  });
  return { engine, storage, net };
}

/** Start, open the (fake) socket and complete the handshake. */
async function online(h: ReturnType<typeof make>, rooms = [roomInfo()]) {
  await h.engine.init();
  h.engine.start();
  await vi.advanceTimersByTimeAsync(1);
  h.net.last.open();
  h.net.last.push(welcome(rooms));
  await vi.advanceTimersByTimeAsync(0);
}

async function reconnect(h: ReturnType<typeof make>, rooms = [roomInfo()]) {
  await vi.advanceTimersByTimeAsync(300);
  h.net.last.open();
  h.net.last.push(welcome(rooms));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  counter = 0;
});
afterEach(() => vi.useRealTimers());

describe('ChatEngine outbox', () => {
  it('writes a message to storage before anything else, even with no connection', async () => {
    const storage = new MemoryStorage();
    storage.rooms.set('r1', { id: 'r1', info: roomInfo(), lastSeq: 0 });
    const h = make({}, storage);
    await h.engine.init();
    const res = h.engine.send('r1', '  hello  ');
    expect(res.ok).toBe(true);
    await h.engine.flushStorage();
    expect([...storage.outbox.values()].map((e) => e.body)).toEqual(['hello']);
    expect(h.engine.items('r1')[0]).toMatchObject({ status: 'sending', mine: true, seq: null });
  });

  it('sends queued messages in order, each linked to the previous unacked one, after a reconnect', async () => {
    const h = make();
    await online(h);
    h.net.last.serverClose();
    const keys = ['one', 'two', 'three'].map((b) => {
      const r = h.engine.send('r1', b);
      return r.ok ? r.key : '';
    });
    expect(h.net.last.of('send')).toHaveLength(0);
    await reconnect(h);
    const sent = h.net.last.of('send');
    expect(sent.map((s) => s.body)).toEqual(['one', 'two', 'three']);
    expect(sent.map((s) => s.prev)).toEqual([undefined, keys[0], keys[1]]);
  });

  it('survives a reload: a new engine over the same storage still holds, then delivers, the message', async () => {
    const storage = new MemoryStorage();
    storage.rooms.set('r1', { id: 'r1', info: roomInfo(), lastSeq: 0 });
    const first = make({}, storage);
    await first.engine.init();
    first.engine.send('r1', 'typed before the tab closed');
    await first.engine.flushStorage();
    first.engine.stop();

    const second = make({}, storage, new FakeNet());
    await second.engine.init();
    expect(second.engine.items('r1').map((i) => [i.body, i.status])).toEqual([
      ['typed before the tab closed', 'sending'],
    ]);
    second.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    second.net.last.open();
    second.net.last.push(welcome());
    await vi.advanceTimersByTimeAsync(0);
    expect(second.net.last.of('send').map((s) => s.body)).toEqual(['typed before the tab closed']);
  });

  it('turns a message into "sent" on ack and removes it from the durable outbox', async () => {
    const h = make();
    await online(h);
    const res = h.engine.send('r1', 'hi');
    if (!res.ok) throw new Error('send failed');
    await h.engine.flushStorage();
    expect(h.storage.outbox.size).toBe(1);
    h.net.last.push({ t: 'ack', room: 'r1', key: res.key, seq: 1, ts: 5 });
    await h.engine.flushStorage();
    expect(h.storage.outbox.size).toBe(0);
    expect(h.engine.items('r1')).toMatchObject([{ key: res.key, seq: 1, status: 'sent' }]);
  });

  it('resends the same key when an ack does not arrive, with a doubling timeout', async () => {
    const h = make();
    await online(h);
    const res = h.engine.send('r1', 'hi');
    if (!res.ok) throw new Error('send failed');
    const t0 = Date.now();
    const sentAt: number[] = [0];
    while (sentAt.length < 4) {
      const before = h.net.last.of('send').length;
      await vi.advanceTimersByTimeAsync(50);
      if (h.net.last.of('send').length > before) sentAt.push(Date.now() - t0);
      if (Date.now() - t0 > 60_000) break;
    }
    const frames = h.net.last.of('send');
    expect(new Set(frames.map((f) => f.key)).size).toBe(1); // same idempotency key every time
    const gaps = sentAt.slice(1).map((t, i) => t - (sentAt[i] as number));
    expect(gaps).toHaveLength(3);
    expect(gaps[0]).toBeGreaterThanOrEqual(1000);
    expect(gaps[0]).toBeLessThan(1100);
    expect(gaps[1]).toBeGreaterThanOrEqual(2000);
    expect(gaps[1]).toBeLessThan(2100);
    expect(gaps[2]).toBeGreaterThanOrEqual(4000);
    expect(gaps[2]).toBeLessThan(4100);
    expect(h.engine.getSnapshot().stats.resends).toBe(3);
  });

  it('shows unconfirmed messages after confirmed ones, whatever the timestamps say', async () => {
    const h = make();
    await online(h);
    h.net.last.serverClose();
    h.engine.send('r1', 'mine, pending');
    await reconnect(h, [roomInfo({ head: 1 })]);
    h.net.last.push({
      t: 'msgs',
      room: 'r1',
      base: 0,
      msgs: [msg(1, BOB, 'from bob')],
      more: false,
    });
    const items = h.engine.items('r1');
    expect(items.map((i) => i.body)).toEqual(['from bob', 'mine, pending']);
    expect(items.map((i) => i.status)).toEqual([null, 'sending']);
  });

  it('retries later on a rate-limit nack, and parks an oversized message as failed for good', async () => {
    const h = make();
    await online(h);
    const a = h.engine.send('r1', 'a');
    const b = h.engine.send('r1', 'b');
    if (!a.ok || !b.ok) throw new Error('send failed');
    const sock = h.net.last;
    const sends = () => sock.of('send');
    expect(sends()).toHaveLength(2);
    sock.push({ t: 'nack', room: 'r1', key: a.key, code: 'rate_limited', retryMs: 700 });
    sock.push({ t: 'nack', room: 'r1', key: b.key, code: 'too_large' });
    await vi.advanceTimersByTimeAsync(699);
    expect(sends()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(sends().map((s) => s.key)).toEqual([a.key, b.key, a.key]);
    expect(h.engine.items('r1').find((i) => i.key === b.key)).toMatchObject({
      status: 'failed',
      failure: 'too_large',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sends().filter((s) => s.key === b.key)).toHaveLength(1);
    h.engine.discard(b.key);
    expect(h.engine.items('r1').map((i) => i.key)).toEqual([a.key]);
  });

  it('heals a lost ack: the replay carries my own message back, which clears it from the outbox', async () => {
    const h = make();
    await online(h);
    const r = h.engine.send('r1', 'ack will be lost');
    if (!r.ok) throw new Error('send failed');
    h.net.last.serverClose();
    await vi.advanceTimersByTimeAsync(300);
    h.net.last.open();
    h.net.last.push(welcome([roomInfo({ head: 1 })]));
    h.net.last.push({
      t: 'msgs',
      room: 'r1',
      base: 0,
      msgs: [{ seq: 1, key: r.key, from: ME.id, body: 'ack will be lost', ts: 9 }],
      more: false,
    });
    await h.engine.flushStorage();
    expect(h.storage.outbox.size).toBe(0);
    const items = h.engine.items('r1');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ seq: 1, status: 'sent' });
    // a duplicate ack for the earlier attempt is harmless
    h.net.last.push({ t: 'ack', room: 'r1', key: r.key, seq: 1, ts: 9, dup: true });
    expect(h.engine.items('r1')).toHaveLength(1);
  });
});

describe('ChatEngine ordering and gaps', () => {
  it('asks for a replay when a message arrives ahead of a hole, and ends up with one ordered copy', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'one') });
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(3, BOB, 'three') });
    expect(h.net.last.of('sync')).toEqual([{ t: 'sync', rooms: { r1: 1 } }]);
    expect(h.engine.items('r1').map((i) => i.body)).toEqual(['one']);
    h.net.last.push({
      t: 'msgs',
      room: 'r1',
      base: 1,
      msgs: [msg(2, BOB, 'two'), msg(3, BOB, 'three')],
      more: false,
    });
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(2, BOB, 'two') }); // late duplicate
    expect(h.engine.items('r1').map((i) => i.body)).toEqual(['one', 'two', 'three']);
  });

  it('does not spam sync requests while one is already in flight', async () => {
    const h = make();
    await online(h);
    for (const s of [3, 4, 5, 6])
      h.net.last.push({ t: 'msg', room: 'r1', m: msg(s, BOB, `m${s}`) });
    expect(h.net.last.of('sync')).toHaveLength(1);
  });

  it('retries the sync if the answer is lost', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(2, BOB, 'two') });
    expect(h.net.last.of('sync')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3100);
    expect(h.net.last.of('sync')).toHaveLength(2);
  });

  it('notices a silently lost message from the heartbeat reply', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'one') });
    h.net.last.push({ t: 'pong', n: 1, heads: { r1: 2 } });
    expect(h.net.last.of('sync')).toEqual([{ t: 'sync', rooms: { r1: 1 } }]);
  });

  it('keeps asking for pages while the server says there is more', async () => {
    const h = make();
    await online(h, [roomInfo({ head: 4 })]);
    h.net.last.push({
      t: 'msgs',
      room: 'r1',
      base: 0,
      msgs: [msg(1, BOB, 'a'), msg(2, BOB, 'b')],
      more: true,
    });
    expect(h.net.last.of('sync').at(-1)).toEqual({ t: 'sync', rooms: { r1: 2 } });
    h.net.last.push({
      t: 'msgs',
      room: 'r1',
      base: 2,
      msgs: [msg(3, BOB, 'c'), msg(4, BOB, 'd')],
      more: false,
    });
    expect(h.engine.items('r1')).toHaveLength(4);
  });

  it('tells the hello which seq it already has, so only the gap is replayed', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'one') });
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(2, BOB, 'two') });
    await h.engine.flushStorage();
    h.net.last.serverClose();
    await vi.advanceTimersByTimeAsync(300);
    h.net.last.open();
    expect(h.net.last.of('hello')[0]?.rooms).toEqual({ r1: 2 });
  });

  it('restores the log and last seq from storage after a restart', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'cached') });
    await h.engine.flushStorage();
    const again = make({}, h.storage, new FakeNet());
    await again.engine.init();
    expect(again.engine.items('r1').map((i) => i.body)).toEqual(['cached']);
    again.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    again.net.last.open();
    expect(again.net.last.of('hello')[0]?.rooms).toEqual({ r1: 1 });
  });
});

describe('ChatEngine receipts', () => {
  it('walks a message through sent, delivered and read as peers report', async () => {
    const h = make();
    await online(h);
    const r = h.engine.send('r1', 'hello');
    if (!r.ok) throw new Error('send failed');
    h.net.last.push({ t: 'ack', room: 'r1', key: r.key, seq: 1, ts: 5 });
    const status = () => h.engine.items('r1')[0]?.status;
    expect(status()).toBe('sent');
    h.net.last.push({ t: 'receipt', room: 'r1', u: BOB.id, d: 1, r: 0 });
    expect(status()).toBe('delivered');
    h.net.last.push({ t: 'receipt', room: 'r1', u: BOB.id, d: 1, r: 1 });
    expect(status()).toBe('read');
    expect(h.engine.items('r1')[0]?.readBy).toBe(1);
  });

  it('never moves a receipt backwards', async () => {
    const h = make();
    await online(h);
    const r = h.engine.send('r1', 'hello');
    if (!r.ok) throw new Error('send failed');
    h.net.last.push({ t: 'ack', room: 'r1', key: r.key, seq: 1, ts: 5 });
    h.net.last.push({ t: 'receipt', room: 'r1', u: BOB.id, d: 1, r: 1 });
    h.net.last.push({ t: 'receipt', room: 'r1', u: BOB.id, d: 0, r: 0 }); // stale, reordered
    expect(h.engine.items('r1')[0]?.status).toBe('read');
  });

  it('reports "delivered" to the server once messages are applied, in one coalesced frame', async () => {
    const h = make();
    await online(h);
    for (const s of [1, 2, 3]) h.net.last.push({ t: 'msg', room: 'r1', m: msg(s, BOB, `m${s}`) });
    expect(h.net.last.of('recv')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.net.last.of('recv')).toEqual([{ t: 'recv', room: 'r1', upTo: 3 }]);
  });

  it('counts unread, clears it on markRead, and sends one read cursor (which implies delivered)', async () => {
    const h = make();
    await online(h);
    for (const s of [1, 2]) h.net.last.push({ t: 'msg', room: 'r1', m: msg(s, BOB, `m${s}`) });
    expect(h.engine.getSnapshot().rooms[0]?.unread).toBe(2);
    h.engine.markRead('r1');
    expect(h.engine.getSnapshot().rooms[0]?.unread).toBe(0);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.net.last.of('read')).toEqual([{ t: 'read', room: 'r1', upTo: 2 }]);
    expect(h.net.last.of('recv')).toHaveLength(0);
  });

  it('clears unread when my other device reads', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'x') });
    h.net.last.push({ t: 'receipt', room: 'r1', u: ME.id, d: 1, r: 1 });
    expect(h.engine.getSnapshot().rooms[0]?.unread).toBe(0);
  });

  it('pushes a read cursor that was set while offline once the connection is back', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'msg', room: 'r1', m: msg(1, BOB, 'x') });
    h.net.last.serverClose();
    h.engine.markRead('r1');
    await reconnect(h, [roomInfo({ head: 1 })]);
    await vi.advanceTimersByTimeAsync(60);
    expect(h.net.last.of('read')).toEqual([{ t: 'read', room: 'r1', upTo: 1 }]);
  });
});

describe('ChatEngine data saver and presence', () => {
  it('shows who is typing, and expires it if the stop frame is lost', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'typing', room: 'r1', u: BOB.id, on: true });
    expect(h.engine.getSnapshot().rooms[0]?.typing).toEqual(['Bob']);
    await vi.advanceTimersByTimeAsync(6100);
    expect(h.engine.getSnapshot().rooms[0]?.typing).toEqual([]);
  });

  it('sends typing at most every 3 seconds while someone keeps typing', async () => {
    const h = make();
    await online(h);
    for (let i = 0; i < 10; i++) {
      h.engine.setTyping('r1', true);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(h.net.last.of('typing').filter((t) => t.on)).toHaveLength(2);
  });

  it('data saver: hello says so, no typing goes out, no presence comes in', async () => {
    const h = make({ dataSaver: true });
    await h.engine.init();
    h.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    h.net.last.open();
    expect(h.net.last.of('hello')[0]?.saver).toBe(true);
    h.net.last.push(welcome());
    h.engine.setTyping('r1', true);
    expect(h.net.last.of('typing')).toHaveLength(0);
    h.net.last.push({ t: 'presence', u: BOB.id, on: true });
    expect(h.engine.getSnapshot().online.size).toBe(0);
  });

  it('switching data saver on mid-session tells the server and drops ephemeral state', async () => {
    const h = make();
    await online(h);
    h.net.last.push({ t: 'presence', u: BOB.id, on: true });
    h.net.last.push({ t: 'typing', room: 'r1', u: BOB.id, on: true });
    h.engine.setDataSaver(true);
    expect(h.net.last.of('prefs')).toEqual([{ t: 'prefs', saver: true }]);
    const snap = h.engine.getSnapshot();
    expect(snap.online.size).toBe(0);
    expect(snap.rooms[0]?.typing).toEqual([]);
  });

  it('reflects presence for a direct message', async () => {
    const h = make();
    const dm = roomInfo({ id: 'dm1', kind: 'dm', name: null, members: [ME, BOB] });
    await online(h, [dm]);
    expect(h.engine.getSnapshot().rooms[0]).toMatchObject({ title: 'Bob', peerOnline: false });
    h.net.last.push({ t: 'presence', u: BOB.id, on: true });
    expect(h.engine.getSnapshot().rooms[0]?.peerOnline).toBe(true);
  });
});

describe('ChatEngine connection state', () => {
  it('reports connecting, online and offline honestly', async () => {
    const h = make();
    await h.engine.init();
    expect(h.engine.getSnapshot().link).toBe('offline');
    h.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.engine.getSnapshot().link).toBe('connecting');
    h.net.last.open();
    expect(h.engine.getSnapshot().link).toBe('connecting'); // socket open, not welcomed yet
    h.net.last.push(welcome());
    expect(h.engine.getSnapshot().link).toBe('online');
    h.net.last.serverClose();
    expect(h.engine.getSnapshot().link).toBe('offline');
    expect(h.engine.getSnapshot().retryAt).not.toBeNull();
  });

  it('abandons a handshake that never produces a welcome', async () => {
    const h = make({ welcomeTimeoutMs: 2000 });
    await h.engine.init();
    h.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    h.net.last.open();
    await vi.advanceTimersByTimeAsync(2001);
    expect(h.engine.getSnapshot().link).toBe('offline');
  });

  it('signs out cleanly when the server rejects the token', async () => {
    const onAuthError = vi.fn();
    const h = make({ onAuthError });
    await h.engine.init();
    h.engine.start();
    await vi.advanceTimersByTimeAsync(1);
    h.net.last.open();
    h.net.last.serverClose(4401);
    expect(onAuthError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.net.sockets).toHaveLength(1);
  });

  it('refuses empty and oversized messages locally', async () => {
    const h = make();
    await online(h);
    expect(h.engine.send('r1', '   ')).toEqual({ ok: false, reason: 'empty' });
    expect(h.engine.send('r1', 'x'.repeat(2001))).toEqual({ ok: false, reason: 'too_long' });
    expect(h.engine.send('nope', 'hi')).toEqual({ ok: false, reason: 'no_room' });
  });
});
