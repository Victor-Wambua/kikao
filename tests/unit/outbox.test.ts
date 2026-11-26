import { describe, expect, it } from 'vitest';
import { Outbox } from '@kikao/client';
import type { OutboxEntry } from '@kikao/client';

const entry = (key: string, room = 'r1'): OutboxEntry => ({
  key,
  room,
  body: `body ${key}`,
  createdAt: 0,
  state: 'pending',
});

const cfg = { ackTimeoutMs: 1000, maxAckTimeoutMs: 8000, maxInFlight: 3 };

describe('Outbox', () => {
  it('sends in creation order and links each message to its unacked predecessor', () => {
    const o = new Outbox(cfg);
    o.add(entry('B'));
    o.add(entry('A'));
    o.add(entry('C', 'r2'));
    const due = o.due(0);
    expect(due.map((d) => [d.item.entry.key, d.prev])).toEqual([
      ['A', undefined],
      ['B', 'A'],
      ['C', undefined],
    ]);
  });

  it('does not resend while an ack is still within its timeout', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    expect(o.due(0)).toHaveLength(1);
    expect(o.due(999)).toHaveLength(0);
    expect(o.hasDue(1000)).toBe(true);
    expect(o.due(1000)).toHaveLength(1);
  });

  it('doubles the ack timeout on each resend, up to the cap', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    const resendTimes: number[] = [];
    let t = 0;
    for (let i = 0; i < 6; i++) {
      expect(o.due(t)).toHaveLength(1);
      resendTimes.push(t);
      t = o.nextWake(t) ?? -1;
    }
    expect(resendTimes).toEqual([0, 1000, 3000, 7000, 15000, 23000]);
  });

  it('marks resends so they can be counted', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    expect(o.due(0)[0]?.isResend).toBe(false);
    expect(o.due(1000)[0]?.isResend).toBe(true);
  });

  it('limits how many sends are in flight', () => {
    const o = new Outbox(cfg);
    for (const k of ['A', 'B', 'C', 'D', 'E']) o.add(entry(k));
    expect(o.due(0).map((d) => d.item.entry.key)).toEqual(['A', 'B', 'C']);
    o.onAck('A', 1, 1);
    expect(o.due(1).map((d) => d.item.entry.key)).toEqual(['D']);
  });

  it('after an ack, the next message no longer waits on it', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    o.add(entry('B'));
    o.due(0);
    o.onAck('A', 1, 1);
    o.onConnect();
    const due = o.due(5);
    expect(due).toHaveLength(1);
    expect(due[0]?.prev).toBeUndefined();
  });

  it('a new connection makes everything unacked due again immediately', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    o.due(0);
    expect(o.due(10)).toHaveLength(0);
    o.onConnect();
    expect(o.due(10)).toHaveLength(1);
  });

  it('retries after a transient nack without counting an attempt', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    o.due(0);
    expect(o.onNack('A', 'rate_limited', 500, 100)).toBe('retry');
    expect(o.due(599)).toHaveLength(0);
    expect(o.due(600)).toHaveLength(1);
    expect(o.get('A')?.attempts).toBe(1);
  });

  it('a gap nack makes the stuck predecessor due at once, but not more often than every 100 ms', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    o.add(entry('B'));
    o.due(0); // both in flight, A's ack timeout is 1000 ms away
    o.onNack('B', 'gap', 150, 50); // too soon after the last send: ignored
    expect(o.due(60)).toHaveLength(0);
    o.onNack('B', 'gap', 150, 120);
    const due = o.due(120);
    expect(due.map((d) => d.item.entry.key)).toEqual(['A']);
    expect(due[0]?.isResend).toBe(true);
    expect(o.due(270).map((d) => d.item.entry.key)).toEqual(['B']);
  });

  it('parks a refused message as failed, stops retrying it and does not block the next one', () => {
    const o = new Outbox(cfg);
    o.add(entry('A'));
    o.add(entry('B'));
    o.due(0);
    expect(o.onNack('A', 'too_large', undefined, 10)).toBe('failed');
    expect(o.get('A')?.entry).toMatchObject({ state: 'failed', failure: 'too_large' });
    o.onConnect();
    const due = o.due(20);
    expect(due.map((d) => d.item.entry.key)).toEqual(['B']);
    expect(due[0]?.prev).toBeUndefined();
    expect(o.unsent).toBe(1);
  });

  it('keeps unacked entries across a reload', () => {
    const o = new Outbox(cfg);
    o.load([entry('B'), entry('A')]);
    expect(o.all().map((i) => i.entry.key)).toEqual(['A', 'B']);
    expect(o.due(0)).toHaveLength(2);
  });

  it('reports the next time it needs attention', () => {
    const o = new Outbox(cfg);
    expect(o.nextWake(0)).toBeNull();
    o.add(entry('A'));
    o.due(0);
    expect(o.nextWake(0)).toBe(1000);
  });
});
