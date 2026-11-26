import { describe, expect, it } from 'vitest';
import { CLOSE, LIMITS, ulid } from '@kikao/protocol';
import type { ClientFrame, ServerFrame } from '@kikao/protocol';
import { Repo } from '../../packages/server/src/db.ts';
import { Hub } from '../../packages/server/src/hub.ts';
import type { Peer, Socket } from '../../packages/server/src/hub.ts';
import { signToken } from '../../packages/server/src/auth.ts';

class FakeSocket implements Socket {
  frames: ServerFrame[] = [];
  bufferedBytes = 0;
  closedWith: number | null = null;
  send(data: string): void {
    this.frames.push(JSON.parse(data) as ServerFrame);
  }
  buffered(): number {
    return this.bufferedBytes;
  }
  close(code: number): void {
    this.closedWith = code;
  }
  of<T extends ServerFrame['t']>(t: T): Extract<ServerFrame, { t: T }>[] {
    return this.frames.filter((f): f is Extract<ServerFrame, { t: T }> => f.t === t);
  }
}

function world(opts: { highWaterMark?: number; ephemeralWaterMark?: number } = {}) {
  const repo = new Repo(':memory:');
  const secret = 's3cret';
  const hub = new Hub({ repo, secret, presenceGraceMs: 0, ...opts });
  const room = repo.listChannels('')[0]?.id ?? '';
  const connect = (name: string, saver = false) => {
    const user = repo.getOrCreateUser(name)?.user;
    if (!user) throw new Error('no user');
    const sock = new FakeSocket();
    const peer: Peer = hub.connect(sock);
    const say = (f: ClientFrame) => peer.onMessage(JSON.stringify(f));
    say({ t: 'hello', v: 1, token: signToken(secret, user), rooms: {}, saver });
    return { user, sock, peer, say };
  };
  return { repo, hub, room, connect };
}

describe('hub: authentication', () => {
  it('requires hello first', () => {
    const { hub } = world();
    const sock = new FakeSocket();
    const peer = hub.connect(sock);
    peer.onMessage(JSON.stringify({ t: 'ping', n: 1 }));
    expect(sock.closedWith).toBe(CLOSE.policy);
  });

  it('closes with 4401 on a bad token so the client signs in again', () => {
    const { hub } = world();
    const sock = new FakeSocket();
    hub.connect(sock).onMessage(JSON.stringify({ t: 'hello', v: 1, token: 'nope', rooms: {} }));
    expect(sock.closedWith).toBe(CLOSE.unauthorized);
    expect(sock.of('error')[0]?.code).toBe('unauthorized');
  });

  it('closes a connection that floods frames', () => {
    const { connect } = world();
    const a = connect('Alice');
    for (let i = 0; i < 300; i++) a.say({ t: 'ping', n: i });
    expect(a.sock.closedWith).toBe(CLOSE.tooFast);
  });
});

describe('hub: sending', () => {
  it("acks the sender and delivers to everyone else, including the sender's other devices", () => {
    const { connect, room } = world();
    const a1 = connect('Alice');
    const a2 = connect('Alice');
    const b = connect('Brian');
    const key = ulid();
    a1.say({ t: 'send', room, key, body: 'hello' });
    expect(a1.sock.of('ack')).toMatchObject([{ key, seq: 1 }]);
    expect(a1.sock.of('msg')).toHaveLength(0);
    for (const other of [a2, b]) {
      expect(other.sock.of('msg')[0]?.m).toMatchObject({
        seq: 1,
        key,
        body: 'hello',
        from: a1.user.id,
      });
    }
  });

  it('absorbs a duplicate key: second ack is flagged, nobody gets the message twice', () => {
    const { connect, room, hub } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    const key = ulid();
    a.say({ t: 'send', room, key, body: 'once' });
    a.say({ t: 'send', room, key, body: 'once' });
    a.say({ t: 'send', room, key, body: 'once' });
    expect(a.sock.of('ack').map((x) => [x.seq, x.dup === true])).toEqual([
      [1, false],
      [1, true],
      [1, true],
    ]);
    expect(b.sock.of('msg')).toHaveLength(1);
    expect(hub.stats.duplicatesAbsorbed).toBe(2);
  });

  it('rejects oversized, empty and control-character bodies with a final nack', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    a.say({ t: 'send', room, key: ulid(), body: 'x'.repeat(LIMITS.maxBodyChars + 1) });
    a.say({ t: 'send', room, key: ulid(), body: '   \n ' });
    a.say({ t: 'send', room, key: ulid(), body: 'bad\u0000byte' });
    expect(a.sock.of('nack').map((n) => n.code)).toEqual(['too_large', 'invalid', 'invalid']);
    expect(a.sock.of('ack')).toHaveLength(0);
  });

  it('rate limits per user and says when to retry', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    for (let i = 0; i < LIMITS.sendBurst + 5; i++)
      a.say({ t: 'send', room, key: ulid(), body: `m${i}` });
    expect(a.sock.of('ack')).toHaveLength(LIMITS.sendBurst);
    const limited = a.sock.of('nack');
    expect(limited).toHaveLength(5);
    expect(limited.every((n) => n.code === 'rate_limited' && (n.retryMs ?? 0) > 0)).toBe(true);
  });

  it('does not charge the rate limit for retries or for "your earlier message is missing" refusals', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const first = ulid();
    a.say({ t: 'send', room, key: first, body: 'stored once' });
    for (let i = 0; i < 40; i++) a.say({ t: 'send', room, key: first, body: 'stored once' });
    const missing = ulid();
    for (let i = 0; i < 20; i++)
      a.say({ t: 'send', room, key: ulid(), body: 'orphan', prev: missing });
    // 60 frames above, yet a full burst of fresh messages still fits
    const fresh = LIMITS.sendBurst - 1;
    for (let i = 0; i < fresh; i++) a.say({ t: 'send', room, key: ulid(), body: `m${i}` });
    expect(a.sock.of('nack').filter((n) => n.code === 'rate_limited')).toHaveLength(0);
    expect(a.sock.of('nack').filter((n) => n.code === 'gap')).toHaveLength(20);
  });

  it("applies the rate limit across all of a user's devices", () => {
    const { connect, room } = world();
    const a1 = connect('Alice');
    const a2 = connect('Alice');
    for (let i = 0; i < LIMITS.sendBurst; i++) a1.say({ t: 'send', room, key: ulid(), body: 'x' });
    a2.say({ t: 'send', room, key: ulid(), body: 'y' });
    expect(a2.sock.of('nack')[0]?.code).toBe('rate_limited');
  });

  it('refuses to post into a room the user is not in', () => {
    const { connect, repo } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    const dm = repo.findOrCreateDm(a.user.id, a.user.id);
    b.say({ t: 'send', room: dm, key: ulid(), body: 'sneaky' });
    expect(b.sock.of('nack')[0]?.code).toBe('forbidden');
  });
});

describe('hub: replay', () => {
  it('replays only what the device is missing', () => {
    const { connect, room, repo } = world();
    const a = connect('Alice');
    for (let i = 1; i <= 5; i++) a.say({ t: 'send', room, key: ulid(), body: `m${i}` });
    const sock = new FakeSocket();
    const peer = hub(repo, a.user, sock);
    peer.onMessage(
      JSON.stringify({ t: 'hello', v: 1, token: tokenFor(a.user), rooms: { [room]: 3 } }),
    );
    const frame = sock.of('msgs')[0];
    expect(frame?.base).toBe(3);
    expect(frame?.msgs.map((m) => m.seq)).toEqual([4, 5]);
    expect(frame?.more).toBe(false);
  });

  function tokenFor(user: { id: string; name: string }) {
    return signToken('s3cret', user);
  }
  function hub(repo: Repo, _u: unknown, sock: FakeSocket) {
    return new Hub({ repo, secret: 's3cret', presenceGraceMs: 0 }).connect(sock);
  }

  it('pages large gaps and signals `more`', () => {
    const { connect, room, repo } = world();
    const a = connect('Alice');
    for (let i = 0; i < 250; i++) repo.appendMessage(room, a.user.id, ulid(), `m${i}`);
    const b = connect('Brian');
    const first = b.sock.of('msgs')[0];
    expect(first?.msgs).toHaveLength(LIMITS.replayPage);
    expect(first?.more).toBe(true);
    b.say({ t: 'sync', rooms: { [room]: 100 } });
    expect(b.sock.of('msgs')[1]?.base).toBe(100);
  });

  it('sends only the tail, flagged as a reset, when a device is too far behind', () => {
    const { connect, room, repo } = world();
    const a = connect('Alice');
    for (let i = 0; i < LIMITS.replayMax + 20; i++)
      repo.appendMessage(room, a.user.id, ulid(), `m${i}`);
    const b = connect('Brian');
    const frame = b.sock.of('msgs')[0];
    expect(frame?.reset).toBe(true);
    expect(frame?.msgs).toHaveLength(LIMITS.historyTail);
    expect(frame?.base).toBe(LIMITS.replayMax + 20 - LIMITS.historyTail);
  });
});

describe('hub: receipts', () => {
  it('tells an author when someone received then read their message', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    a.say({ t: 'send', room, key: ulid(), body: 'hi' });
    b.say({ t: 'recv', room, upTo: 1 });
    b.say({ t: 'read', room, upTo: 1 });
    expect(a.sock.of('receipt').map((r) => [r.u === b.user.id, r.d, r.r])).toEqual([
      [true, 1, 0],
      [true, 1, 1],
    ]);
  });

  it('does not tell authors whose messages the cursor does not newly cover', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    const c = connect('Carol');
    a.say({ t: 'send', room, key: ulid(), body: 'hi' });
    c.say({ t: 'recv', room, upTo: 1 });
    expect(b.sock.of('receipt')).toHaveLength(0);
    expect(a.sock.of('receipt')).toHaveLength(1);
  });

  it("syncs read state to the reader's other device", () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const b1 = connect('Brian');
    const b2 = connect('Brian');
    a.say({ t: 'send', room, key: ulid(), body: 'hi' });
    b1.say({ t: 'read', room, upTo: 1 });
    expect(b2.sock.of('receipt')[0]).toMatchObject({ u: b1.user.id, r: 1 });
  });

  it('ignores a duplicate cursor update', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    a.say({ t: 'send', room, key: ulid(), body: 'hi' });
    b.say({ t: 'read', room, upTo: 1 });
    b.say({ t: 'read', room, upTo: 1 });
    expect(a.sock.of('receipt')).toHaveLength(1);
  });
});

describe('hub: ephemeral traffic and backpressure', () => {
  it('relays typing to other members but not to the typist', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    const b = connect('Brian');
    a.say({ t: 'typing', room, on: true });
    expect(b.sock.of('typing')).toMatchObject([{ u: a.user.id, on: true }]);
    expect(a.sock.of('typing')).toHaveLength(0);
  });

  it('data saver devices neither send nor receive typing and presence', () => {
    const { connect, room } = world();
    const saver = connect('Alice', true);
    const b = connect('Brian');
    b.say({ t: 'typing', room, on: true });
    saver.say({ t: 'typing', room, on: true });
    expect(saver.sock.of('typing')).toHaveLength(0);
    expect(b.sock.of('typing')).toHaveLength(0);
    expect(saver.sock.of('presence')).toHaveLength(0);
    expect(saver.sock.of('welcome')[0]?.online).toBeUndefined();
    // but durable traffic still flows
    b.say({ t: 'send', room, key: ulid(), body: 'still here' });
    expect(saver.sock.of('msg')).toHaveLength(1);
  });

  it('announces presence and drops it after the last device leaves', () => {
    const { connect } = world();
    const a = connect('Alice');
    const b1 = connect('Brian');
    expect(a.sock.of('presence')).toMatchObject([{ u: b1.user.id, on: true }]);
    const b2 = connect('Brian');
    expect(a.sock.of('presence')).toHaveLength(1);
    b1.peer.onClose();
    expect(a.sock.of('presence')).toHaveLength(1);
    b2.peer.onClose();
    expect(a.sock.of('presence').map((p) => p.on)).toEqual([true, false]);
  });

  it('drops typing frames to a backed-up socket instead of queueing them', () => {
    const { connect, room, hub } = world({ ephemeralWaterMark: 1000 });
    const a = connect('Alice');
    const b = connect('Brian');
    b.sock.bufferedBytes = 5000;
    a.say({ t: 'typing', room, on: true });
    expect(b.sock.of('typing')).toHaveLength(0);
    expect(hub.stats.ephemeralDropped).toBe(1);
  });

  it('disconnects a consumer that is too slow, and a durable frame is never silently dropped', () => {
    const { connect, room, hub } = world({ highWaterMark: 1000 });
    const a = connect('Alice');
    const b = connect('Brian');
    b.sock.bufferedBytes = 5000;
    a.say({ t: 'send', room, key: ulid(), body: 'important' });
    expect(b.sock.closedWith).toBe(CLOSE.slowConsumer);
    expect(b.sock.of('msg')).toHaveLength(0);
    expect(hub.stats.slowConsumersDropped).toBe(1);
  });
});

describe('hub: heartbeat reply', () => {
  it('answers ping with the head of every room so a client can spot a lost message', () => {
    const { connect, room } = world();
    const a = connect('Alice');
    a.say({ t: 'send', room, key: ulid(), body: 'x' });
    a.say({ t: 'ping', n: 7 });
    expect(a.sock.of('pong')[0]).toMatchObject({ n: 7, heads: { [room]: 1 } });
  });
});
