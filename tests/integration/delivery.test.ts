import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ulid } from '@kikao/protocol';
import {
  RawClient,
  INVITE,
  makeClient,
  seeded,
  signIn,
  sleep,
  startServer,
  waitFor,
} from '../helpers/harness.ts';
import type { RunningServer, TestClient } from '../helpers/harness.ts';
import { createKikaoServer } from '@kikao/server';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function world(names: string[], serverOpts = {}) {
  const s = await startServer(serverOpts);
  cleanup.push(() => s.server.close());
  const clients: TestClient[] = [];
  for (const n of names) {
    const c = await makeClient(s.http, s.ws, n);
    cleanup.push(() => c.engine.stop());
    clients.push(c);
  }
  return { s, clients };
}

const messagesInDb = (s: RunningServer, room: string) =>
  s.server.repo.messagesAfter(room, 0, 10_000);

describe('exactly-once delivery', () => {
  it('offline send -> reconnect -> every message arrives once, in order, on every device', async () => {
    const { s, clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];

    a.engine.setProfile('offline');
    await waitFor(() => a.engine.getSnapshot().link === 'offline', 'A offline');
    for (const body of ['first', 'second', 'third']) a.engine.send(a.general, body);

    // Nothing leaks out while offline, and the UI says so honestly.
    await sleep(150);
    expect(b.bodies()).toEqual([]);
    expect(a.engine.items(a.general).map((i) => i.status)).toEqual([
      'sending',
      'sending',
      'sending',
    ]);
    expect(a.engine.getSnapshot().unsent).toBe(3);

    a.engine.setProfile('normal');
    await waitFor(() => b.bodies().length === 3, 'B has 3 messages');
    await waitFor(() => a.engine.getSnapshot().unsent === 0, 'A outbox drained');
    await sleep(300); // a duplicate, if one were coming, would land by now

    expect(b.bodies()).toEqual(['first', 'second', 'third']);
    expect(a.bodies()).toEqual(['first', 'second', 'third']);
    const stored = messagesInDb(s, a.general);
    expect(stored.map((m) => m.body)).toEqual(['first', 'second', 'third']);
    expect(stored.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(a.storage.outbox.size).toBe(0);
  });

  it('absorbs the same idempotency key sent again and again, across connections', async () => {
    const { s, clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    const key = ulid();

    for (let i = 0; i < 3; i++) {
      const raw = await RawClient.connect(s.ws);
      await raw.hello(a.token);
      raw.send({ t: 'send', room: a.general, key, body: 'only once' });
      raw.send({ t: 'send', room: a.general, key, body: 'only once' });
      await waitFor(() => raw.of('ack').length === 2, 'two acks');
      expect(raw.of('ack').every((x) => x.seq === 1)).toBe(true);
      expect(raw.of('ack').map((x) => x.dup === true)).toEqual([i > 0, true]);
      raw.close();
    }

    await waitFor(() => b.bodies().length === 1, 'B got it');
    await sleep(150);
    expect(b.bodies()).toEqual(['only once']);
    expect(messagesInDb(s, a.general)).toHaveLength(1);
    expect(s.server.hub.stats.duplicatesAbsorbed).toBe(5);
  });

  it('survives a server restart mid-session without losing or duplicating anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kikao-restart-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'kikao.db');

    let s = await startServer({ dbPath });
    const { port } = s;
    const a = await makeClient(s.http, s.ws, 'Amina');
    const b = await makeClient(s.http, s.ws, 'Baraka');
    cleanup.push(
      () => a.engine.stop(),
      () => b.engine.stop(),
    );

    a.engine.send(a.general, 'before restart');
    await waitFor(() => b.bodies().length === 1, 'first message delivered');

    await s.server.close(); // the process dies; sockets are cut
    await waitFor(() => a.engine.getSnapshot().link === 'offline', 'A notices');

    a.engine.send(a.general, 'A while down 1');
    a.engine.send(a.general, 'A while down 2');
    b.engine.send(b.general, 'B while down');
    expect(a.engine.getSnapshot().unsent).toBe(2);

    // Same database, same address: the server comes back with the history it had.
    s = await startServer({ dbPath, port });
    cleanup.push(() => s.server.close());
    await waitFor(
      () => a.bodies().length === 4 && b.bodies().length === 4,
      'both clients converge after the restart',
      20_000,
    );
    await sleep(300);

    const stored = messagesInDb(s, a.general);
    expect(stored).toHaveLength(4);
    expect(stored.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(a.bodies()).toEqual(stored.map((m) => m.body));
    expect(b.bodies()).toEqual(stored.map((m) => m.body));
    // per-author order is preserved
    const aOrder = stored.filter((m) => m.from === a.user.id).map((m) => m.body);
    expect(aOrder).toEqual(['before restart', 'A while down 1', 'A while down 2']);
    expect(a.engine.getSnapshot().unsent).toBe(0);
    expect(b.engine.getSnapshot().unsent).toBe(0);
  });

  it('puts messages back in order when frames arrive shuffled and are sometimes lost', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const lossy = {
      latencyMs: 8,
      jitterMs: 40,
      loss: 0.15,
      dropEveryMs: 0,
      blocked: false,
    };
    const mk = (name: string, seed: number) =>
      makeClient(s.http, s.ws, name, {
        random: seeded(seed),
        simAllowReorder: true,
        simProfiles: { '2g': lossy },
        initialProfile: '2g',
        outbox: { ackTimeoutMs: 250, maxAckTimeoutMs: 1000, maxInFlight: 6 },
        connection: {
          backoff: { baseMs: 20, capMs: 200, factor: 2 },
          pingIntervalMs: 250,
          pongTimeoutMs: 400,
          maxMissedPongs: 3,
        },
        welcomeTimeoutMs: 1000,
        syncRetryMs: 300,
      });
    const a = await mk('Amina', 11);
    const b = await mk('Baraka', 22);
    cleanup.push(
      () => a.engine.stop(),
      () => b.engine.stop(),
    );

    const N = 30;
    for (let i = 0; i < N; i++) {
      a.engine.send(a.general, `a${i}`);
      b.engine.send(b.general, `b${i}`);
      if (i % 5 === 4) await sleep(60);
    }

    await waitFor(
      () => a.bodies().length === 2 * N && b.bodies().length === 2 * N,
      'every message reaches both clients',
      60_000,
    );
    await waitFor(
      () => a.engine.getSnapshot().unsent === 0 && b.engine.getSnapshot().unsent === 0,
      'outboxes drained',
      30_000,
    );

    const stored = messagesInDb(s, a.general);
    expect(stored).toHaveLength(2 * N);
    expect(new Set(stored.map((m) => m.key)).size).toBe(2 * N);
    expect(a.bodies()).toEqual(stored.map((m) => m.body));
    expect(b.bodies()).toEqual(stored.map((m) => m.body));
    for (const who of ['a', 'b']) {
      const mine = stored.map((m) => m.body).filter((x) => x.startsWith(who));
      expect(mine).toEqual(Array.from({ length: N }, (_, i) => `${who}${i}`));
    }
    const dropped =
      a.engine.getSnapshot().stats.simDropped + b.engine.getSnapshot().stats.simDropped;
    expect(dropped).toBeGreaterThan(0); // the test really did lose frames
  }, 90_000);
});

describe('two devices, one person', () => {
  it('shows a message sent on one device on the other, and shares read state', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const signed = await signIn(s.http, 'Amina');
    const a1 = await makeClient(s.http, s.ws, 'Amina', {}, undefined, signed);
    const a2 = await makeClient(s.http, s.ws, 'Amina', {}, undefined, signed);
    const b = await makeClient(s.http, s.ws, 'Baraka');
    cleanup.push(
      () => a1.engine.stop(),
      () => a2.engine.stop(),
      () => b.engine.stop(),
    );

    a1.engine.send(a1.general, 'from my phone');
    await waitFor(() => a2.bodies().length === 1 && b.bodies().length === 1, 'both see it');
    const onLaptop = a2.engine.items(a2.general)[0];
    expect(onLaptop).toMatchObject({ mine: true, body: 'from my phone' });
    expect(onLaptop?.status).not.toBe('sending');

    b.engine.send(b.general, 'hi Amina');
    await waitFor(() => a1.bodies().length === 2 && a2.bodies().length === 2, 'both get the reply');
    expect(a1.engine.getSnapshot().rooms.find((r) => r.id === a1.general)?.unread).toBe(1);
    expect(a2.engine.getSnapshot().rooms.find((r) => r.id === a2.general)?.unread).toBe(1);

    a1.engine.markRead(a1.general);
    await waitFor(
      () => a2.engine.getSnapshot().rooms.find((r) => r.id === a2.general)?.unread === 0,
      'laptop badge clears when the phone reads',
    );
  });

  it('a message queued offline on one device does not duplicate when the other device saw it', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const signed = await signIn(s.http, 'Amina');
    const a1 = await makeClient(s.http, s.ws, 'Amina', {}, undefined, signed);
    const a2 = await makeClient(s.http, s.ws, 'Amina', {}, undefined, signed);
    cleanup.push(
      () => a1.engine.stop(),
      () => a2.engine.stop(),
    );

    a1.engine.setProfile('offline');
    await waitFor(() => a1.engine.getSnapshot().link === 'offline', 'a1 offline');
    a1.engine.send(a1.general, 'queued on a1');
    a2.engine.send(a2.general, 'sent on a2');
    await waitFor(() => a2.bodies().length === 1, 'a2 message stored');
    a1.engine.setProfile('normal');
    await waitFor(() => a1.bodies().length === 2 && a2.bodies().length === 2, 'both converge');
    await sleep(200);
    expect(a1.bodies()).toEqual(a2.bodies());
    expect(messagesInDb(s, a1.general)).toHaveLength(2);
  });
});

describe('receipts end to end', () => {
  it('moves a message from sent to delivered to read as the recipient acts', async () => {
    const { clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    const sent = a.engine.send(a.general, 'did you get this?');
    if (!sent.ok) throw new Error('send failed');
    const status = () => a.engine.items(a.general).find((i) => i.key === sent.key)?.status;

    await waitFor(() => status() === 'delivered', 'delivered');
    expect(b.engine.getSnapshot().rooms.find((r) => r.id === b.general)?.unread).toBe(
      0 + 1 - 1 + 1 - 1 + 1,
    );
    b.engine.markRead(b.general);
    await waitFor(() => status() === 'read', 'read');
    expect(a.engine.items(a.general)[0]?.readBy).toBe(1);
  });

  it('does not claim "delivered" while the only other member is offline', async () => {
    const { clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    b.engine.setProfile('offline');
    await waitFor(() => b.engine.getSnapshot().link === 'offline', 'B offline');
    const sent = a.engine.send(a.general, 'are you there?');
    if (!sent.ok) throw new Error('send failed');
    await waitFor(() => a.engine.items(a.general)[0]?.status === 'sent', 'stored');
    await sleep(300);
    expect(a.engine.items(a.general)[0]?.status).toBe('sent');
    b.engine.setProfile('normal');
    await waitFor(
      () => a.engine.items(a.general)[0]?.status === 'delivered',
      'delivered on reconnect',
    );
  });
});

describe('replay and history', () => {
  it('a returning device receives only the gap, and a brand-new one on a busy room gets the tail', async () => {
    const { s, clients } = await world(['Amina']);
    const [a] = clients as [TestClient];
    const author = s.server.repo.getOrCreateUser('Seeder')?.user;
    if (!author) throw new Error('no seeder');
    for (let i = 1; i <= 700; i++)
      s.server.repo.appendMessage(a.general, author.id, ulid(), `old ${i}`);

    // Amina was online for none of it. Her cached log is empty, the gap is > replayMax: tail + reset.
    await waitFor(() => a.bodies().length === 50, 'tail of 50');
    expect(a.bodies()[49]).toBe('old 700');
    expect(a.bodies()[0]).toBe('old 651');
    expect(a.engine.getSnapshot().rooms.find((r) => r.id === a.general)?.hasEarlier).toBe(true);

    a.engine.loadEarlier(a.general);
    await waitFor(() => a.bodies().length === 100, 'older page loaded');
    expect(a.bodies()[0]).toBe('old 601');
    expect(a.bodies()).toHaveLength(100);

    // Reconnect: only the 3 she missed travel.
    a.engine.setProfile('offline');
    await waitFor(() => a.engine.getSnapshot().link === 'offline', 'offline');
    for (let i = 701; i <= 703; i++)
      s.server.repo.appendMessage(a.general, author.id, ulid(), `old ${i}`);
    const before = a.engine.getSnapshot().stats.bytesIn;
    a.engine.setProfile('normal');
    await waitFor(() => a.bodies().length === 103, 'gap replayed');
    expect(a.bodies().slice(-3)).toEqual(['old 701', 'old 702', 'old 703']);
    expect(a.engine.getSnapshot().stats.bytesIn - before).toBeLessThan(2500);
  });
});

describe('rooms and direct messages over REST', () => {
  it('pushes a new DM to the other person and lets them talk', async () => {
    const { s, clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    const res = await fetch(`${s.http}/api/dm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ userId: b.user.id }),
    });
    const { id } = (await res.json()) as { id: string };
    await waitFor(
      () => b.engine.getSnapshot().rooms.some((r) => r.id === id),
      'DM appears for Baraka',
    );
    expect(b.engine.getSnapshot().rooms.find((r) => r.id === id)?.title).toBe('Amina');
    a.engine.send(id, 'private hello');
    await waitFor(() => b.bodies(id).length === 1, 'DM delivered');
    expect(b.bodies(id)).toEqual(['private hello']);
    // and nobody else can read it
    const c = await makeClient(s.http, s.ws, 'Chebet');
    cleanup.push(() => c.engine.stop());
    expect(c.engine.items(id)).toEqual([]);
  });

  it('creates a channel and lets another member join it', async () => {
    const { s, clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    const auth = (t: string) => ({
      'content-type': 'application/json',
      authorization: `Bearer ${t}`,
    });
    const made = await fetch(`${s.http}/api/rooms`, {
      method: 'POST',
      headers: auth(a.token),
      body: JSON.stringify({ name: 'Field Team' }),
    });
    const { id } = (await made.json()) as { id: string };
    await waitFor(
      () => a.engine.getSnapshot().rooms.some((r) => r.title === 'field-team'),
      'A sees it',
    );
    expect(b.engine.getSnapshot().rooms.some((r) => r.id === id)).toBe(false);
    await fetch(`${s.http}/api/rooms/${id}/join`, { method: 'POST', headers: auth(b.token) });
    await waitFor(() => b.engine.getSnapshot().rooms.some((r) => r.id === id), 'B joined');
    a.engine.send(id, 'welcome to the channel');
    await waitFor(() => b.bodies(id).length === 1, 'channel message delivered');
  });
});

describe('typing and presence', () => {
  it('shows typing and presence, and goes quiet in data-saver mode', async () => {
    const { clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    await waitFor(() => a.engine.getSnapshot().online.has(b.user.id), 'A sees B online');
    b.engine.setTyping(b.general, true);
    await waitFor(
      () =>
        a.engine
          .getSnapshot()
          .rooms.find((r) => r.id === a.general)
          ?.typing.includes('Baraka'),
      'A sees B typing',
    );

    a.engine.setDataSaver(true);
    await sleep(50);
    expect(a.engine.getSnapshot().online.size).toBe(0);
    b.engine.setTyping(b.general, false);
    await sleep(3100);
    b.engine.setTyping(b.general, true);
    await sleep(200);
    expect(a.engine.getSnapshot().rooms.find((r) => r.id === a.general)?.typing).toEqual([]);
    // data saver does not stop messages
    b.engine.send(b.general, 'still arrives');
    await waitFor(() => a.bodies().includes('still arrives'), 'message under data saver');
  }, 20_000);
});

describe('transport safety', () => {
  it('rejects a bad token with 4401 and a bad invite with 403', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const raw = await RawClient.connect(s.ws);
    raw.send({ t: 'hello', v: 1, token: 'forged', rooms: {} });
    await waitFor(() => raw.closeCode !== null, 'closed');
    expect(raw.closeCode).toBe(4401);
    const res = await fetch(`${s.http}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mallory', invite: 'WRONG' }),
    });
    expect(res.status).toBe(403);
    const anon = await fetch(`${s.http}/api/users`);
    expect(anon.status).toBe(401);
  });

  it('closes an oversized frame and nacks an oversized message', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const { token } = await signIn(s.http, 'Amina');
    const raw = await RawClient.connect(s.ws);
    await raw.hello(token);
    const room = raw.of('welcome')[0]?.rooms[0]?.id ?? '';
    raw.send({ t: 'send', room, key: ulid(), body: 'x'.repeat(2500) });
    await waitFor(() => raw.of('nack')[0], 'nack');
    expect(raw.of('nack')[0]?.code).toBe('too_large');
    raw.ws.send('x'.repeat(40_000));
    await waitFor(() => raw.closeCode !== null, 'closed');
    expect(raw.closeCode).toBe(1009);
  });

  it('rate limits a burst of sends and tells the client when to retry', async () => {
    const s = await startServer();
    cleanup.push(() => s.server.close());
    const { token } = await signIn(s.http, 'Amina');
    const raw = await RawClient.connect(s.ws);
    await raw.hello(token);
    const room = raw.of('welcome')[0]?.rooms[0]?.id ?? '';
    for (let i = 0; i < 30; i++) raw.send({ t: 'send', room, key: ulid(), body: `m${i}` });
    await waitFor(() => raw.of('ack').length + raw.of('nack').length === 30, 'all answered');
    expect(raw.of('ack')).toHaveLength(20);
    expect(raw.of('nack').every((n) => n.code === 'rate_limited' && (n.retryMs ?? 0) > 0)).toBe(
      true,
    );
  });

  it('the engine rides out a rate limit by waiting, not by dropping messages', async () => {
    const { s, clients } = await world(['Amina', 'Baraka']);
    const [a, b] = clients as [TestClient, TestClient];
    for (let i = 0; i < 35; i++) a.engine.send(a.general, `burst ${i}`);
    await waitFor(() => b.bodies().length === 35, 'all 35 arrive', 30_000);
    expect(b.bodies()).toEqual(Array.from({ length: 35 }, (_, i) => `burst ${i}`));
    expect(messagesInDb(s, a.general)).toHaveLength(35);
  }, 40_000);

  it('drops a connection that stops answering pings (half-open) and shows the user offline', async () => {
    const s = await startServer({ pingIntervalMs: 80 });
    cleanup.push(() => s.server.close());
    const watcher = await makeClient(s.http, s.ws, 'Amina');
    cleanup.push(() => watcher.engine.stop());
    const { token, user } = await signIn(s.http, 'Ghost');
    const ghost = await RawClient.connect(s.ws, { autoPong: false });
    await ghost.hello(token);
    await waitFor(() => watcher.engine.getSnapshot().online.has(user.id), 'ghost shows online');
    await waitFor(() => ghost.closeCode !== null, 'server terminates the silent socket', 3000);
    await waitFor(() => !watcher.engine.getSnapshot().online.has(user.id), 'ghost shows offline');
  });

  it('a restarted server accepts the same session token (the secret is persisted)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kikao-secret-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'k.db');
    const first = createKikaoServer({ dbPath, invite: INVITE, port: 0 });
    const port = await first.listen();
    const { token } = await signIn(`http://127.0.0.1:${port}`, 'Amina');
    await first.close();
    const second = createKikaoServer({ dbPath, invite: INVITE, port: 0 });
    const port2 = await second.listen();
    cleanup.push(() => second.close());
    const raw = await RawClient.connect(`ws://127.0.0.1:${port2}/ws`);
    await raw.hello(token);
    expect(raw.of('welcome')).toHaveLength(1);
  });
});
