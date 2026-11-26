import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection, DEFAULT_CONNECTION } from '@kikao/client';
import type { ConnectionConfig } from '@kikao/client';
import { FakeNet } from '../helpers/fake-net.ts';

const cfg: ConnectionConfig = {
  ...DEFAULT_CONNECTION,
  pingIntervalMs: 10_000,
  pongTimeoutMs: 4_000,
  maxMissedPongs: 2,
};

function setup(random = () => 0) {
  const net = new FakeNet();
  const events: string[] = [];
  const pings: number[] = [];
  const conn = new Connection(
    () => 'ws://test',
    net.factory,
    {
      onOpen: () => events.push('open'),
      onMessage: () => events.push('message'),
      onClose: (c) => events.push(`close:${c}`),
      onState: (s) => events.push(`state:${s}`),
      onPingDue: (n) => pings.push(n),
    },
    cfg,
    undefined,
    random,
  );
  return { net, conn, events, pings };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

describe('reconnect backoff', () => {
  it('waits longer after every failed attempt (exponential, capped)', async () => {
    const { net, conn } = setup(() => 0); // jitter = 0 -> delay = ceiling / 2
    conn.start();
    const times: number[] = [];
    for (let i = 0; i < 9; i++) {
      times.push(Date.now());
      net.last.serverClose();
      const wait = (conn.nextRetryAt ?? 0) - Date.now();
      await vi.advanceTimersByTimeAsync(wait);
    }
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    expect(gaps).toEqual([250, 500, 1000, 2000, 4000, 8000, 15000, 15000]);
    expect(net.sockets).toHaveLength(10);
  });

  it('keeps the jitter within the documented bounds', async () => {
    const { net, conn } = setup(Math.random);
    conn.start();
    for (let attempt = 0; attempt < 8; attempt++) {
      net.last.serverClose();
      const wait = (conn.nextRetryAt ?? 0) - Date.now();
      const ceiling = Math.min(30_000, 500 * 2 ** attempt);
      expect(wait).toBeGreaterThanOrEqual(Math.floor(ceiling / 2));
      expect(wait).toBeLessThanOrEqual(ceiling);
      await vi.advanceTimersByTimeAsync(wait);
    }
  });

  it('starts over from the shortest delay once a handshake completes', async () => {
    const { net, conn } = setup(() => 0);
    conn.start();
    for (let i = 0; i < 4; i++) {
      net.last.serverClose();
      await vi.advanceTimersByTimeAsync((conn.nextRetryAt ?? 0) - Date.now());
    }
    expect(conn.attempt).toBe(4);
    net.last.open();
    conn.markHealthy();
    expect(conn.attempt).toBe(0);
    net.last.serverClose();
    expect((conn.nextRetryAt ?? 0) - Date.now()).toBe(250);
  });

  it('does not reset on a bare TCP open, so a server that accepts then drops is still backed off', async () => {
    const { net, conn } = setup(() => 0);
    conn.start();
    net.last.open();
    net.last.serverClose();
    await vi.advanceTimersByTimeAsync(250);
    net.last.open();
    net.last.serverClose();
    expect((conn.nextRetryAt ?? 0) - Date.now()).toBe(500);
  });

  it('reconnectNow skips the wait', async () => {
    const { net, conn } = setup(() => 0);
    conn.start();
    net.last.serverClose();
    expect(conn.state).toBe('waiting');
    conn.reconnectNow();
    expect(conn.state).toBe('connecting');
    expect(net.sockets).toHaveLength(2);
  });

  it('stop() cancels a pending retry', async () => {
    const { net, conn } = setup(() => 0);
    conn.start();
    net.last.serverClose();
    conn.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(net.sockets).toHaveLength(1);
    expect(conn.state).toBe('idle');
  });

  it('ignores late events from a socket it already abandoned', async () => {
    const { net, conn, events } = setup(() => 0);
    conn.start();
    const stale = net.last;
    stale.open();
    conn.markHealthy();
    conn.drop();
    await vi.advanceTimersByTimeAsync(250);
    const before = events.length;
    stale.onmessage?.('{"t":"pong"}');
    stale.onclose?.(1006, '');
    expect(events.length).toBe(before);
    expect(net.sockets).toHaveLength(2);
  });
});

describe('heartbeat and half-open detection', () => {
  it('pings on schedule while the link is healthy', async () => {
    const { net, conn, pings } = setup();
    conn.start();
    net.last.open();
    conn.markHealthy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pings).toEqual([1]);
    net.last.onmessage?.('{"t":"pong"}');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pings).toEqual([1, 2]);
  });

  it('declares a silent socket dead after two unanswered pings and reconnects', async () => {
    const { net, conn, events, pings } = setup();
    conn.start();
    net.last.open();
    conn.markHealthy();
    // socket says "open" but nothing ever comes back
    await vi.advanceTimersByTimeAsync(10_000); // ping 1
    await vi.advanceTimersByTimeAsync(4_000); // miss 1 -> probe again
    expect(pings).toEqual([1, 2]);
    expect(conn.state).toBe('open');
    await vi.advanceTimersByTimeAsync(4_000); // miss 2 -> dead
    expect(events).toContain('close:1006');
    expect(conn.state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(250);
    expect(net.sockets).toHaveLength(2);
    expect(net.sockets[0]?.closed).toBe(true);
  });

  it('any inbound frame counts as proof of life, so one lost pong does not tear the link down', async () => {
    const { net, conn } = setup();
    conn.start();
    net.last.open();
    conn.markHealthy();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(4_000); // one miss
    net.last.onmessage?.('{"t":"msg"}');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(conn.state).toBe('open');
  });

  it('can slow the heartbeat down (data saver)', async () => {
    const { net, conn, pings } = setup();
    conn.start();
    net.last.open();
    conn.setPingInterval(30_000);
    conn.markHealthy();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(pings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(pings).toEqual([1]);
  });
});
