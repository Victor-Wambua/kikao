/**
 * The demo's lab runs the server's real Hub and Repo (on sql.js through the demo's node:sqlite
 * shim) and the client's real ChatEngine. These tests drive it the way a visitor does.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { provideSqlJs, sqliteModule } from '../../demo/shims/sqlite.ts';
import type { Lab as LabType } from '../../demo/src/lab.ts';

let Lab: typeof LabType;

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  provideSqlJs(await initSqlJs({ wasmBinary: new Uint8Array(readFileSync(wasm)).buffer }));
  const real = process.getBuiltinModule.bind(process);
  process.getBuiltinModule = ((id: string) =>
    id === 'node:sqlite' ? sqliteModule : real(id as 'node:fs')) as typeof process.getBuiltinModule;
  ({ Lab } = await import('../../demo/src/lab.ts'));
});

const labs: LabType[] = [];
afterEach(() => {
  while (labs.length) labs.pop()?.dispose();
});

async function start(engine: Record<string, unknown> = {}): Promise<LabType> {
  const lab = new Lab({ timing: 'fast', engine });
  labs.push(lab);
  await lab.start();
  await until(() => lab.phones.every((p) => lab.snapshot(p.id).link === 'online'), 'all online');
  return lab;
}

async function until(fn: () => boolean, what: string, ms = 15_000): Promise<void> {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const [A, B, C] = [0, 1, 2];
const SEEDED = 5;

describe('demo lab', () => {
  it('starts with the seeded history on every phone', async () => {
    const lab = await start();
    await until(() => lab.verdict().ok, 'seed converged');
    expect(lab.server().count).toBe(SEEDED);
    for (const p of lab.phones) expect(p.engine.items(lab.general)).toHaveLength(SEEDED);
  });

  it('delivers messages written offline once, in order, after reconnecting', async () => {
    const lab = await start();
    const [a, b] = [lab.phones[A]!, lab.phones[B]!];
    lab.setProfile(b.id, 'offline');
    await until(() => lab.snapshot(b.id).link === 'offline', 'b offline');
    lab.send(b.id, 'offline one');
    lab.send(b.id, 'offline two');
    lab.send(a.id, 'from amina while baraka is away');
    await until(() => lab.server().count === SEEDED + 1, 'amina stored');
    expect(lab.snapshot(b.id).unsent).toBe(2);
    expect(lab.verdict().ok).toBe(false);

    lab.setProfile(b.id, 'normal');
    await until(() => lab.verdict().ok, 'converged');
    const bodies = a.engine.items(lab.general).map((i) => i.body);
    expect(bodies.slice(SEEDED)).toEqual([
      'from amina while baraka is away',
      'offline one',
      'offline two',
    ]);
    expect(lab.server().count).toBe(SEEDED + 3);
    expect(lab.server().stats.messagesStored).toBe(3);
  });

  it('recognises a resend when the acknowledgement is lost and settles on the repeated ack', async () => {
    // No heartbeat, so the only way the phone can learn the message is stored is the server's reply.
    const lab = await start({
      connection: {
        backoff: { baseMs: 20, capMs: 200, factor: 2 },
        pingIntervalMs: 600_000,
        pongTimeoutMs: 300,
        maxMissedPongs: 2,
      },
    });
    const c = lab.phones[C]!;
    lab.setDropAcks(c.id, true);
    lab.send(c.id, 'did this arrive?');
    await until(() => lab.server().stats.duplicatesAbsorbed >= 2, 'server saw two resends');
    expect(lab.server().count).toBe(SEEDED + 1);
    expect(lab.server().stats.messagesStored).toBe(1);
    expect(lab.snapshot(c.id).unsent).toBe(1);

    lab.setDropAcks(c.id, false);
    await until(() => lab.snapshot(c.id).unsent === 0, 'repeated ack arrives');
    await until(() => lab.verdict().ok, 'converged');
    expect(lab.server().count).toBe(SEEDED + 1);
    expect(lab.server().stats.messagesStored).toBe(1);
    expect(lab.events.some((e) => e.kind === 'dup')).toBe(true);
  });

  it('settles a message whose acknowledgement never arrives through the replay on resync', async () => {
    const lab = await start();
    const c = lab.phones[C]!;
    lab.setDropAcks(c.id, true);
    lab.send(c.id, 'no ack for this one');
    await until(() => lab.snapshot(c.id).unsent === 0, 'reconciled without any ack');
    await until(() => lab.verdict().ok, 'converged');
    expect(lab.server().count).toBe(SEEDED + 1);
    expect(lab.server().stats.messagesStored).toBe(1);
  });

  it('converges to one log on a lossy network without duplicates', async () => {
    const lab = await start();
    for (const p of lab.phones) lab.setLoss(p.id, 0.35);
    for (let i = 0; i < 4; i++) for (const p of lab.phones) lab.send(p.id, `${p.user.name} ${i}`);
    for (const p of lab.phones) lab.setLoss(p.id, 0);
    await until(() => lab.verdict().ok, 'converged', 30_000);
    expect(lab.server().count).toBe(SEEDED + 12);
    for (const p of lab.phones) {
      const keys = p.engine.items(lab.general).map((i) => i.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toHaveLength(SEEDED + 12);
    }
  }, 40_000);

  it('keeps the outbox across an app restart', async () => {
    const lab = await start();
    const b = lab.phones[B]!;
    lab.setProfile(b.id, 'offline');
    await until(() => lab.snapshot(b.id).link === 'offline', 'offline');
    lab.send(b.id, 'written before the restart');
    await lab.restart(b.id);
    expect(lab.snapshot(b.id).unsent).toBe(1);
    lab.setProfile(b.id, 'normal');
    await until(() => lab.verdict().ok, 'converged');
    expect(lab.server().count).toBe(SEEDED + 1);
  });
});
