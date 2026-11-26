import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { safeEqual, signToken, verifyToken } from './auth.ts';
import { normalizeRoomName } from './db.ts';
import type { Repo } from './db.ts';
import type { Hub } from './hub.ts';
import { BucketMap } from './ratelimit.ts';

export interface HttpOptions {
  repo: Repo;
  hub: Hub;
  secret: string;
  invite: string;
  staticDir: string;
  now?: () => number;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4096) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' && v.length <= max ? v : '');

export function createHttpHandler(opts: HttpOptions) {
  const { repo, hub, secret, invite, staticDir } = opts;
  const now = opts.now ?? Date.now;
  const sessionBuckets = new BucketMap(10, 10 / 60, now);

  const authed = (req: IncomingMessage) => {
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    const claims = token ? verifyToken(secret, token, now()) : null;
    const user = claims ? repo.getUser(claims.uid) : undefined;
    if (!user) throw new HttpError(401, 'sign in again');
    return user;
  };

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const method = req.method ?? 'GET';

    if (path === '/api/session' && method === 'POST') {
      const ip = req.socket.remoteAddress ?? 'unknown';
      if (sessionBuckets.take(ip) > 0) throw new HttpError(429, 'too many sign-in attempts');
      const body = await readJson(req);
      if (!safeEqual(str(body.invite, 64).trim().toUpperCase(), invite.toUpperCase())) {
        throw new HttpError(403, 'invite code not recognised');
      }
      const result = repo.getOrCreateUser(str(body.name, 100));
      if (!result) {
        throw new HttpError(
          400,
          'use 1 to 32 letters, numbers, spaces, dots, dashes or apostrophes',
        );
      }
      if (result.created) {
        const general = repo.listChannels(result.user.id).find((c) => c.name === 'general');
        if (general) hub.roomChanged(general.id);
      }
      return json(res, 200, {
        token: signToken(secret, result.user, now()),
        user: result.user,
        created: result.created,
      });
    }

    const me = authed(req);

    if (path === '/api/invite' && method === 'GET') return json(res, 200, { invite });
    if (path === '/api/users' && method === 'GET')
      return json(res, 200, { users: repo.listUsers() });
    if (path === '/api/rooms' && method === 'GET') {
      return json(res, 200, { channels: repo.listChannels(me.id) });
    }
    if (path === '/api/rooms' && method === 'POST') {
      const body = await readJson(req);
      const name = normalizeRoomName(str(body.name, 100));
      if (!name)
        throw new HttpError(400, 'channel names are 2 to 40 characters: a-z, 0-9 and dashes');
      const made = repo.createChannel(name, me.id);
      if (!made) throw new HttpError(400, 'invalid channel name');
      repo.addMember(made.id, me.id);
      hub.roomChanged(made.id);
      return json(res, made.created ? 201 : 200, { id: made.id, created: made.created });
    }
    const join = /^\/api\/rooms\/([A-Za-z0-9_-]{1,40})\/join$/.exec(path);
    if (join && method === 'POST') {
      const id = join[1] as string;
      if (repo.roomKind(id) !== 'channel') throw new HttpError(404, 'no such channel');
      repo.addMember(id, me.id);
      hub.roomChanged(id);
      return json(res, 200, { id });
    }
    if (path === '/api/dm' && method === 'POST') {
      const body = await readJson(req);
      const other = repo.getUser(str(body.userId, 40));
      if (!other) throw new HttpError(404, 'no such person');
      const id = repo.findOrCreateDm(me.id, other.id);
      hub.roomChanged(id);
      return json(res, 200, { id });
    }
    throw new HttpError(404, 'not found');
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string): void {
    if (req.method !== 'GET' && req.method !== 'HEAD')
      throw new HttpError(405, 'method not allowed');
    let rel = decodeURIComponent(urlPath);
    if (rel.includes('\0')) throw new HttpError(400, 'bad path');
    rel = normalize(rel).replace(/^([/\\])+/, '');
    if (rel.split(sep).includes('..')) throw new HttpError(400, 'bad path');
    let file = join(staticDir, rel || 'index.html');
    let stat = safeStat(file);
    if (stat?.isDirectory()) {
      file = join(file, 'index.html');
      stat = safeStat(file);
    }
    if (!stat) {
      // Single-page app: unknown extension-less paths fall back to the shell.
      if (extname(rel) !== '') throw new HttpError(404, 'not found');
      file = join(staticDir, 'index.html');
      stat = safeStat(file);
      if (!stat) throw new HttpError(404, 'client not built: run npm run build');
    }
    const etag = `"${createHash('sha1').update(`${stat.size}-${stat.mtimeMs}`).digest('hex').slice(0, 16)}"`;
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz') {
        return json(res, 200, { ok: true, connections: hub.connections, stats: hub.stats });
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname);
      serveStatic(req, res, url.pathname);
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      if (e instanceof URIError) return json(res, 400, { error: 'bad path' });
      json(res, 500, { error: 'internal error' });
    }
  };
}

function safeStat(path: string) {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}
