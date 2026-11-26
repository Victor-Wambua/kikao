import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSimulator } from '@kikao/client';
import { FakeNet } from '../helpers/fake-net.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

function open(sim: ReturnType<typeof createSimulator>, net: FakeNet) {
  const received: string[] = [];
  const closes: number[] = [];
  const sock = sim.factory('ws://x');
  sock.onmessage = (d) => received.push(d);
  sock.onclose = (c) => closes.push(c);
  return { sock, received, closes, net };
}

describe('network simulator', () => {
  it('passes traffic straight through on a normal link', async () => {
    const net = new FakeNet();
    const sim = createSimulator(net.factory);
    const { sock, received } = open(sim, net);
    await vi.advanceTimersByTimeAsync(1);
    net.last.open();
    sock.send('1');
    await vi.advanceTimersByTimeAsync(1);
    expect(net.last.sent).toHaveLength(1);
    net.last.onmessage?.('pong');
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual(['pong']);
  });

  it('offline: new connections fail and open ones are cut', async () => {
    const net = new FakeNet();
    const sim = createSimulator(net.factory);
    const live = open(sim, net);
    await vi.advanceTimersByTimeAsync(1);
    net.last.open();
    sim.setProfile('offline');
    expect(live.closes).toEqual([1006]);
    const next = open(sim, net);
    await vi.advanceTimersByTimeAsync(1);
    expect(next.closes).toEqual([1006]);
    expect(net.sockets).toHaveLength(1); // the failed attempt never reached the network
    sim.setProfile('normal');
    open(sim, net);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.sockets).toHaveLength(2);
  });

  it('2G: adds latency in both directions and loses about the configured share of frames', async () => {
    const net = new FakeNet();
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const sim = createSimulator(net.factory, { random });
    sim.setProfile('2g');
    const { sock, received } = open(sim, net);
    await vi.advanceTimersByTimeAsync(2000);
    net.last.open();
    sock.send('0');
    await vi.advanceTimersByTimeAsync(100);
    expect(net.last.sent).toHaveLength(0); // still in flight
    await vi.advanceTimersByTimeAsync(600);
    const N = 2000;
    for (let i = 0; i < N; i++) {
      sock.send(String(i));
      net.last.onmessage?.(`r${i}`);
    }
    await vi.advanceTimersByTimeAsync(5000);
    const lostOut = N + 1 - net.last.sent.length;
    const lostIn = N - received.length;
    expect(lostOut / N).toBeGreaterThan(0.07);
    expect(lostOut / N).toBeLessThan(0.13);
    expect(lostIn / N).toBeGreaterThan(0.07);
    expect(lostIn / N).toBeLessThan(0.13);
    expect(sim.dropped).toBe(lostOut + lostIn);
  });

  it('2G keeps frames in order (as TCP would) unless reordering is switched on', async () => {
    const net = new FakeNet();
    const sim = createSimulator(net.factory, {
      profiles: { '2g': { latencyMs: 10, jitterMs: 50, loss: 0, dropEveryMs: 0, blocked: false } },
    });
    sim.setProfile('2g');
    const { received } = open(sim, net);
    await vi.advanceTimersByTimeAsync(200);
    net.last.open();
    for (let i = 0; i < 50; i++) net.last.onmessage?.(String(i));
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(Array.from({ length: 50 }, (_, i) => String(i)));
  });

  it('flaky: cuts the link at random intervals', async () => {
    const net = new FakeNet();
    const sim = createSimulator(net.factory);
    sim.setProfile('flaky');
    const { closes } = open(sim, net);
    await vi.advanceTimersByTimeAsync(300);
    net.last.open();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(closes).toEqual([1006]);
  });
});
