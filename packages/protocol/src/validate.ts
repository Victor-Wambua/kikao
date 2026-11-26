import { isUlid } from './ulid.ts';
import { LIMITS } from './limits.ts';
import type { ClientFrame, ServerFrame } from './frames.ts';

export type Parsed<T> = { ok: true; frame: T } | { ok: false; code: string; message: string };

const fail = (message: string, code = 'invalid'): Parsed<never> => ({ ok: false, code, message });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 40 && /^[A-Za-z0-9_-]+$/.test(v);

const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function isCursorMap(v: unknown): v is Record<string, number> {
  if (!isObj(v)) return false;
  const entries = Object.entries(v);
  return entries.length <= 200 && entries.every(([k, n]) => isId(k) && isSeq(n));
}

/** Validate one inbound client frame. Never throws; never trusts shape. */
export function parseClientFrame(raw: string): Parsed<ClientFrame> {
  if (raw.length > LIMITS.maxFrameBytes) return fail('frame too large', 'too_large');
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return fail('not JSON');
  }
  if (!isObj(v) || typeof v.t !== 'string') return fail('missing frame type');

  switch (v.t) {
    case 'hello':
      if (typeof v.token !== 'string' || v.token.length > 1024) return fail('bad token');
      if (v.v !== 1) return fail('unsupported protocol version', 'version');
      if (!isCursorMap(v.rooms)) return fail('bad rooms');
      return {
        ok: true,
        frame: { t: 'hello', v: 1, token: v.token, rooms: v.rooms, saver: v.saver === true },
      };
    case 'send': {
      if (!isId(v.room)) return fail('bad room');
      if (!isUlid(v.key)) return fail('bad key');
      if (typeof v.body !== 'string') return fail('bad body');
      if (v.prev !== undefined && !isUlid(v.prev)) return fail('bad prev');
      return {
        ok: true,
        frame: {
          t: 'send',
          room: v.room,
          key: v.key,
          body: v.body,
          ...(v.prev !== undefined ? { prev: v.prev as string } : {}),
        },
      };
    }
    case 'sync':
      if (!isCursorMap(v.rooms)) return fail('bad rooms');
      return { ok: true, frame: { t: 'sync', rooms: v.rooms } };
    case 'history':
      if (!isId(v.room) || !isSeq(v.before)) return fail('bad history request');
      return {
        ok: true,
        frame: {
          t: 'history',
          room: v.room,
          before: v.before,
          ...(isSeq(v.limit) ? { limit: v.limit } : {}),
        },
      };
    case 'recv':
    case 'read':
      if (!isId(v.room) || !isSeq(v.upTo)) return fail('bad cursor');
      return { ok: true, frame: { t: v.t, room: v.room, upTo: v.upTo } };
    case 'typing':
      if (!isId(v.room) || typeof v.on !== 'boolean') return fail('bad typing');
      return { ok: true, frame: { t: 'typing', room: v.room, on: v.on } };
    case 'prefs':
      if (typeof v.saver !== 'boolean') return fail('bad prefs');
      return { ok: true, frame: { t: 'prefs', saver: v.saver } };
    case 'ping':
      if (!isSeq(v.n)) return fail('bad ping');
      return { ok: true, frame: { t: 'ping', n: v.n } };
    default:
      return fail(`unknown frame type ${v.t.slice(0, 20)}`);
  }
}

const SERVER_TYPES = new Set([
  'welcome',
  'msgs',
  'msg',
  'ack',
  'nack',
  'history',
  'receipt',
  'typing',
  'presence',
  'room',
  'pong',
  'error',
]);

/**
 * The client only checks the envelope of server frames: the server is trusted for shape,
 * but a proxy or a corrupted frame must not crash the UI.
 */
export function parseServerFrame(raw: string): Parsed<ServerFrame> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return fail('not JSON');
  }
  if (!isObj(v) || typeof v.t !== 'string' || !SERVER_TYPES.has(v.t)) return fail('unknown frame');
  return { ok: true, frame: v as unknown as ServerFrame };
}
