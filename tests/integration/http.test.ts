import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INVITE, signIn, startServer } from '../helpers/harness.ts';
import type { RunningServer } from '../helpers/harness.ts';

let dir: string;
let s: RunningServer;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kikao-static-'));
  mkdirSync(join(dir, 'icons'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>shell</title>');
  writeFileSync(join(dir, 'app.js'), 'console.log(1)');
  writeFileSync(join(dir, 'icons', 'a.svg'), '<svg/>');
  s = await startServer({ staticDir: dir });
});
afterAll(async () => {
  await s.server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** fetch() normalises `..` away, so send the raw path with node:http. */
function raw(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: s.port, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('static files and headers', () => {
  it('serves the shell with a strict CSP and no sniffing or framing', async () => {
    const res = await fetch(`${s.http}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('serves assets with the right type and honours ETag revalidation', async () => {
    const first = await fetch(`${s.http}/app.js`);
    expect(first.headers.get('content-type')).toContain('text/javascript');
    const etag = first.headers.get('etag') ?? '';
    const again = await fetch(`${s.http}/app.js`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
  });

  it('falls back to the shell for app routes but 404s a missing file', async () => {
    expect((await fetch(`${s.http}/some/route`)).status).toBe(200);
    expect((await fetch(`${s.http}/missing.js`)).status).toBe(404);
  });

  it('does not let a path escape the static directory', async () => {
    for (const p of [
      '/../package.json',
      '/%2e%2e/%2e%2e/etc/passwd',
      '/..%2f..%2fetc%2fpasswd',
      '/icons/../../x',
    ]) {
      const r = await raw(p);
      expect(r.body).not.toContain('root:');
      expect(r.body).not.toContain('"name": "kikao"');
      expect([200, 400, 404]).toContain(r.status);
    }
  });

  it('rejects writes to static paths', async () => {
    const res = await fetch(`${s.http}/app.js`, { method: 'POST' });
    expect(res.status).toBe(405);
  });

  it('reports health without leaking anything private', async () => {
    const res = await fetch(`${s.http}/healthz`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(JSON.stringify(body)).not.toContain(INVITE);
  });
});

describe('REST validation', () => {
  it('rejects bad names, oversized bodies and non-JSON', async () => {
    const post = (body: string) =>
      fetch(`${s.http}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    expect((await post(JSON.stringify({ name: '<script>', invite: INVITE }))).status).toBe(400);
    expect((await post('not json')).status).toBe(400);
    expect((await post(JSON.stringify({ name: 'x', invite: 'y'.repeat(9000) }))).status).toBe(413);
  });

  it('rate limits repeated sign-in attempts from one address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 14; i++) {
      const r = await fetch(`${s.http}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Guesser', invite: `WRONG-${i}` }),
      });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 5).every((x) => x === 403)).toBe(true);
    expect(statuses).toContain(429);
  });

  it('maps the same display name to the same account on a second device', async () => {
    const fresh = await startServer();
    try {
      const a = await signIn(fresh.http, 'Same Person');
      const b = await signIn(fresh.http, '  same   PERSON ');
      expect(b.user.id).toBe(a.user.id);
      expect(b.user.name).toBe('Same Person');
    } finally {
      await fresh.server.close();
    }
  });
});
