import WebSocket from 'ws';
import { createKikaoServer } from '@kikao/server';
import type { KikaoOptions, KikaoServer } from '@kikao/server';
import { ChatEngine, MemoryStorage } from '@kikao/client';
import type { EngineConfig, SocketFactory, SocketLike } from '@kikao/client';
import type { ClientFrame, ServerFrame, UserRef } from '@kikao/protocol';

export const INVITE = 'TEST-1234';

export interface RunningServer {
  server: KikaoServer;
  port: number;
  http: string;
  ws: string;
}

export async function startServer(over: KikaoOptions = {}): Promise<RunningServer> {
  const server = createKikaoServer({
    dbPath: ':memory:',
    invite: INVITE,
    secret: 'test-secret',
    port: 0,
    presenceGraceMs: 0,
    pingIntervalMs: 5000,
    ...over,
  });
  const port = await server.listen();
  return { server, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws` };
}

export async function signIn(
  http: string,
  name: string,
  invite = INVITE,
): Promise<{ token: string; user: UserRef }> {
  const res = await fetch(`${http}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, invite }),
  });
  if (!res.ok) throw new Error(`sign-in failed: ${res.status}`);
  return (await res.json()) as { token: string; user: UserRef };
}

/** Adapter from the `ws` package to the engine's SocketLike. */
export const wsFactory: SocketFactory = (url) => {
  const ws = new WebSocket(url);
  const s: SocketLike = {
    send: (d) => ws.send(d),
    close: (c, r) => {
      try {
        ws.close(c, r);
      } catch {
        /* closing a socket that never opened */
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
  };
  ws.on('open', () => s.onopen?.());
  ws.on('message', (d) => s.onmessage?.(d.toString()));
  ws.on('close', (c, r) => s.onclose?.(c, r.toString()));
  ws.on('error', () => undefined); // `close` always follows
  return s;
};

export async function waitFor<T>(
  fn: () => T | undefined | false | null,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Timings shortened so reconnects and retries happen in milliseconds, not seconds. */
export const FAST: Partial<EngineConfig> = {
  connection: {
    backoff: { baseMs: 20, capMs: 200, factor: 2 },
    pingIntervalMs: 400,
    pongTimeoutMs: 300,
    maxMissedPongs: 2,
  },
  outbox: { ackTimeoutMs: 400, maxAckTimeoutMs: 2000, maxInFlight: 8 },
  welcomeTimeoutMs: 2000,
  cursorDebounceMs: 20,
  syncRetryMs: 300,
};

export interface TestClient {
  engine: ChatEngine;
  storage: MemoryStorage;
  user: UserRef;
  token: string;
  general: string;
  bodies(room?: string): string[];
}

export async function makeClient(
  http: string,
  wsUrl: string,
  name: string,
  over: Partial<EngineConfig> = {},
  storage = new MemoryStorage(),
  signed?: { token: string; user: UserRef },
): Promise<TestClient> {
  const { token, user } = signed ?? (await signIn(http, name));
  const engine = new ChatEngine({
    url: wsUrl,
    token,
    me: user,
    storage,
    socketFactory: wsFactory,
    ...FAST,
    ...over,
  });
  await engine.init();
  engine.start();
  await waitFor(() => engine.getSnapshot().link === 'online', `${name} online`);
  const general = await waitFor(
    () => engine.getSnapshot().rooms.find((r) => r.title === 'general')?.id,
    `${name} has #general`,
  );
  return {
    engine,
    storage,
    user,
    token,
    general,
    bodies: (room = general) => engine.items(room).map((i) => i.body),
  };
}

/** A bare protocol client for tests that need to say things the engine never would. */
export class RawClient {
  readonly frames: ServerFrame[] = [];
  closeCode: number | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => this.frames.push(JSON.parse(d.toString()) as ServerFrame));
    ws.on('close', (code) => (this.closeCode = code));
  }

  static async connect(
    url: string,
    opts: ConstructorParameters<typeof WebSocket>[2] = {},
  ): Promise<RawClient> {
    const ws = new WebSocket(url, opts);
    const c = new RawClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return c;
  }

  send(frame: ClientFrame | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  of<T extends ServerFrame['t']>(t: T): Extract<ServerFrame, { t: T }>[] {
    return this.frames.filter((f): f is Extract<ServerFrame, { t: T }> => f.t === t);
  }

  async hello(token: string, rooms: Record<string, number> = {}): Promise<void> {
    this.send({ t: 'hello', v: 1, token, rooms });
    await waitFor(() => this.of('welcome')[0], 'welcome');
  }

  close(): void {
    this.ws.close();
  }
}

/** Deterministic PRNG so chaos tests fail the same way twice. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
