import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LIMITS } from '@kikao/protocol';
import type { Limits } from '@kikao/protocol';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { Repo, generateInvite, generateSecret } from './db.ts';
import { Hub } from './hub.ts';
import { createHttpHandler } from './http.ts';

export interface KikaoOptions {
  port?: number;
  host?: string;
  /** SQLite file path, or ':memory:'. */
  dbPath?: string;
  secret?: string;
  invite?: string;
  staticDir?: string;
  limits?: Limits;
  /** WebSocket ping interval (half-open detection). */
  pingIntervalMs?: number;
  presenceGraceMs?: number;
  ephemeralWaterMark?: number;
  highWaterMark?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface KikaoServer {
  readonly repo: Repo;
  readonly hub: Hub;
  readonly invite: string;
  readonly secret: string;
  /** Resolves with the bound port. */
  listen(): Promise<number>;
  close(): Promise<void>;
}

export function createKikaoServer(opts: KikaoOptions = {}): KikaoServer {
  const repo = new Repo(opts.dbPath ?? ':memory:', opts.now);
  const secret = opts.secret ?? repo.ensureMeta('secret', generateSecret);
  const invite = opts.invite ?? repo.ensureMeta('invite', generateInvite);
  const log = opts.log ?? (() => undefined);
  const hub = new Hub({
    repo,
    secret,
    log,
    limits: opts.limits ?? LIMITS,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.presenceGraceMs !== undefined ? { presenceGraceMs: opts.presenceGraceMs } : {}),
    ...(opts.ephemeralWaterMark !== undefined
      ? { ephemeralWaterMark: opts.ephemeralWaterMark }
      : {}),
    ...(opts.highWaterMark !== undefined ? { highWaterMark: opts.highWaterMark } : {}),
  });
  const handler = createHttpHandler({
    repo,
    hub,
    secret,
    invite,
    staticDir: opts.staticDir ?? './dist/client',
    ...(opts.now ? { now: opts.now } : {}),
  });

  const http: Server = createServer((req, res) => {
    void handler(req, res);
  });
  http.requestTimeout = 15_000;
  http.headersTimeout = 10_000;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: (opts.limits ?? LIMITS).maxFrameBytes,
    // Frames are tiny JSON; per-message deflate costs CPU and memory for little gain.
    perMessageDeflate: false,
  });

  http.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const alive = new WeakMap<WebSocket, boolean>();
  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true);
    const peer = hub.connect({
      send: (data) => {
        if (ws.readyState === ws.OPEN) ws.send(data);
      },
      buffered: () => ws.bufferedAmount,
      close: (code, reason) => ws.close(code, reason),
    });
    // A client that never says hello is dropped after a few seconds.
    const helloTimer = setTimeout(() => ws.close(1008, 'hello timeout'), 5000);
    ws.once('message', () => clearTimeout(helloTimer));
    ws.on('message', (data, isBinary) => {
      alive.set(ws, true);
      if (isBinary) {
        ws.close(1003, 'text frames only');
        return;
      }
      peer.onMessage(data.toString());
    });
    ws.on('pong', () => alive.set(ws, true));
    ws.on('close', () => {
      clearTimeout(helloTimer);
      peer.onClose();
    });
    ws.on('error', () => ws.terminate());
  });

  // Half-open detection: a socket that did not answer the previous ping is dead.
  let heartbeat: NodeJS.Timeout | undefined;
  const startHeartbeat = () => {
    heartbeat = setInterval(() => {
      for (const ws of wss.clients) {
        if (alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        alive.set(ws, false);
        ws.ping();
      }
    }, opts.pingIntervalMs ?? 20_000);
    heartbeat.unref();
  };

  return {
    repo,
    hub,
    invite,
    secret,
    listen: () =>
      new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
          http.off('error', reject);
          startHeartbeat();
          resolve((http.address() as AddressInfo).port);
        });
      }),
    close: async () => {
      if (heartbeat) clearInterval(heartbeat);
      hub.dispose();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
      repo.close();
    },
  };
}
