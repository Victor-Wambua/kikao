import type * as SqliteModule from 'node:sqlite';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { LIMITS, ulid } from '@kikao/protocol';
import type { Message, PeerCursor, RoomInfo, UserRef } from '@kikao/protocol';

// `process.getBuiltinModule` keeps bundlers and test runners from trying to resolve `sqlite`.
const sqlite = process.getBuiltinModule('node:sqlite') as typeof SqliteModule;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm')),
  name TEXT,
  name_key TEXT UNIQUE,
  dm_key TEXT UNIQUE,
  head INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE members (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  joined_at INTEGER NOT NULL,
  joined_seq INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  read INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX members_user ON members (user_id);
CREATE TABLE messages (
  room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL,
  key TEXT NOT NULL,
  author TEXT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (room_id, seq),
  UNIQUE (author, key)
) WITHOUT ROWID;
`;

export type AppendResult =
  | { ok: true; seq: number; ts: number; dup: boolean }
  | { ok: false; code: 'gap' | 'key_reuse' | 'forbidden' };

export interface CursorChange {
  changed: boolean;
  /** Range of seqs whose receipt state may have changed: (from, to]. */
  from: number;
  to: number;
  delivered: number;
  read: number;
}

interface MsgRow {
  seq: number;
  key: string;
  author: string;
  body: string;
  ts: number;
}

const toMessage = (r: MsgRow): Message => ({
  seq: r.seq,
  key: r.key,
  from: r.author,
  body: r.body,
  ts: r.ts,
});

export function normalizeName(raw: string): string | null {
  const name = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > LIMITS.maxNameChars) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u.test(name)) return null;
  return name;
}

export function normalizeRoomName(raw: string): string | null {
  const name = raw.trim().toLowerCase().replace(/\s+/g, '-');
  if (name.length < 2 || name.length > LIMITS.maxRoomNameChars) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return null;
  return name;
}

export class Repo {
  readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new sqlite.DatabaseSync(path);
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
    }
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  private q(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (row.user_version === 0) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(SCHEMA);
        this.db.exec('PRAGMA user_version = 1');
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
      this.createChannel('general', null);
      this.createChannel('random', null);
    }
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  /** Run fn inside one immediate transaction; roll back on throw. */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /* --------------------------------- meta --------------------------------- */

  getMeta(key: string): string | undefined {
    const r = this.q('SELECT value FROM meta WHERE key = ?').get(key) as
      { value: string } | undefined;
    return r?.value;
  }

  setMeta(key: string, value: string): void {
    this.q(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  /** Read a meta value, generating and storing it on first use. */
  ensureMeta(key: string, make: () => string): string {
    const existing = this.getMeta(key);
    if (existing !== undefined) return existing;
    const v = make();
    this.setMeta(key, v);
    return v;
  }

  /* --------------------------------- users --------------------------------- */

  /** Display-name sign-in: the same name always maps to the same user. */
  getOrCreateUser(rawName: string): { user: UserRef; created: boolean } | null {
    const name = normalizeName(rawName);
    if (!name) return null;
    const nameKey = name.toLocaleLowerCase('en');
    return this.tx(() => {
      const existing = this.q('SELECT id, name FROM users WHERE name_key = ?').get(nameKey) as
        UserRef | undefined;
      if (existing) return { user: { id: existing.id, name: existing.name }, created: false };
      const id = ulid();
      this.q('INSERT INTO users (id, name, name_key, created_at) VALUES (?, ?, ?, ?)').run(
        id,
        name,
        nameKey,
        this.now(),
      );
      const general = this.q("SELECT id FROM rooms WHERE name_key = 'general'").get() as
        { id: string } | undefined;
      if (general) this.addMember(general.id, id);
      return { user: { id, name }, created: true };
    });
  }

  getUser(id: string): UserRef | undefined {
    return this.q('SELECT id, name FROM users WHERE id = ?').get(id) as UserRef | undefined;
  }

  listUsers(): UserRef[] {
    return this.q('SELECT id, name FROM users ORDER BY name_key').all() as unknown as UserRef[];
  }

  /* --------------------------------- rooms --------------------------------- */

  createChannel(rawName: string, creator: string | null): { id: string; created: boolean } | null {
    const name = normalizeRoomName(rawName);
    if (!name) return null;
    return this.tx(() => {
      const existing = this.q('SELECT id FROM rooms WHERE name_key = ?').get(name) as
        { id: string } | undefined;
      if (existing) return { id: existing.id, created: false };
      const id = ulid();
      this.q(
        "INSERT INTO rooms (id, kind, name, name_key, created_at) VALUES (?, 'channel', ?, ?, ?)",
      ).run(id, name, name, this.now());
      if (creator) this.addMember(id, creator);
      return { id, created: true };
    });
  }

  findOrCreateDm(a: string, b: string): string {
    const dmKey = [a, b].sort().join(':');
    return this.tx(() => {
      const existing = this.q('SELECT id FROM rooms WHERE dm_key = ?').get(dmKey) as
        { id: string } | undefined;
      if (existing) return existing.id;
      const id = ulid();
      this.q("INSERT INTO rooms (id, kind, dm_key, created_at) VALUES (?, 'dm', ?, ?)").run(
        id,
        dmKey,
        this.now(),
      );
      this.addMember(id, a);
      if (a !== b) this.addMember(id, b);
      return id;
    });
  }

  addMember(roomId: string, userId: string): boolean {
    const room = this.q('SELECT head FROM rooms WHERE id = ?').get(roomId) as
      { head: number } | undefined;
    if (!room) return false;
    const r = this.q(
      'INSERT OR IGNORE INTO members (room_id, user_id, joined_at, joined_seq) VALUES (?, ?, ?, ?)',
    ).run(roomId, userId, this.now(), room.head);
    return Number(r.changes) > 0;
  }

  isMember(roomId: string, userId: string): boolean {
    return !!this.q('SELECT 1 FROM members WHERE room_id = ? AND user_id = ?').get(roomId, userId);
  }

  roomKind(roomId: string): 'channel' | 'dm' | undefined {
    const r = this.q('SELECT kind FROM rooms WHERE id = ?').get(roomId) as
      { kind: 'channel' | 'dm' } | undefined;
    return r?.kind;
  }

  head(roomId: string): number {
    const r = this.q('SELECT head FROM rooms WHERE id = ?').get(roomId) as
      { head: number } | undefined;
    return r?.head ?? 0;
  }

  roomIdsForUser(userId: string): string[] {
    const rows = this.q('SELECT room_id FROM members WHERE user_id = ?').all(userId) as unknown as {
      room_id: string;
    }[];
    return rows.map((r) => r.room_id);
  }

  memberIds(roomId: string): string[] {
    const rows = this.q('SELECT user_id FROM members WHERE room_id = ?').all(roomId) as unknown as {
      user_id: string;
    }[];
    return rows.map((r) => r.user_id);
  }

  headsForUser(userId: string): Record<string, number> {
    const rows = this.q(
      'SELECT r.id AS id, r.head AS head FROM rooms r JOIN members m ON m.room_id = r.id WHERE m.user_id = ?',
    ).all(userId) as unknown as { id: string; head: number }[];
    return Object.fromEntries(rows.map((r) => [r.id, r.head]));
  }

  listChannels(userId: string): { id: string; name: string; joined: boolean; members: number }[] {
    const rows = this.q(
      `SELECT r.id AS id, r.name AS name,
              EXISTS (SELECT 1 FROM members m WHERE m.room_id = r.id AND m.user_id = ?) AS joined,
              (SELECT COUNT(*) FROM members m2 WHERE m2.room_id = r.id) AS members
       FROM rooms r WHERE r.kind = 'channel' ORDER BY r.name`,
    ).all(userId) as unknown as { id: string; name: string; joined: number; members: number }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      joined: r.joined === 1,
      members: Number(r.members),
    }));
  }

  roomInfo(roomId: string, viewer: string): RoomInfo | undefined {
    const room = this.q('SELECT id, kind, name, head FROM rooms WHERE id = ?').get(roomId) as
      { id: string; kind: 'channel' | 'dm'; name: string | null; head: number } | undefined;
    if (!room) return undefined;
    const rows = this.q(
      `SELECT u.id AS id, u.name AS name, m.delivered AS d, m.read AS r, m.joined_seq AS js
       FROM members m JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY u.name_key`,
    ).all(roomId) as unknown as { id: string; name: string; d: number; r: number; js: number }[];
    const me = rows.find((r) => r.id === viewer);
    if (!me) return undefined;
    const peers: PeerCursor[] = rows
      .filter((r) => r.id !== viewer)
      .map((r) => ({ u: r.id, d: r.d, r: r.r }));
    return {
      id: room.id,
      kind: room.kind,
      name: room.name,
      head: room.head,
      members: rows.map((r) => ({ id: r.id, name: r.name })),
      delivered: me.d,
      read: Math.max(me.r, me.js),
      peers,
    };
  }

  /* -------------------------------- messages -------------------------------- */

  /**
   * Store a message exactly once. The (author, key) pair is the idempotency key: a retry
   * returns the original seq and timestamp instead of inserting again.
   * `prev` is the author's previous unacked key; if it is unknown the caller's earlier
   * message has not arrived yet, so we refuse rather than store them out of order.
   */
  appendMessage(
    roomId: string,
    author: string,
    key: string,
    body: string,
    prev?: string,
  ): AppendResult {
    return this.tx(() => {
      const existing = this.q(
        'SELECT room_id, seq, ts FROM messages WHERE author = ? AND key = ?',
      ).get(author, key) as { room_id: string; seq: number; ts: number } | undefined;
      if (existing) {
        if (existing.room_id !== roomId) return { ok: false, code: 'key_reuse' } as const;
        return { ok: true, seq: existing.seq, ts: existing.ts, dup: true } as const;
      }
      if (!this.isMember(roomId, author)) return { ok: false, code: 'forbidden' } as const;
      if (
        prev &&
        !this.q('SELECT 1 FROM messages WHERE author = ? AND key = ?').get(author, prev)
      ) {
        return { ok: false, code: 'gap' } as const;
      }
      const row = this.q('UPDATE rooms SET head = head + 1 WHERE id = ? RETURNING head').get(
        roomId,
      ) as { head: number };
      const ts = this.now();
      this.q(
        'INSERT INTO messages (room_id, seq, key, author, body, ts) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(roomId, row.head, key, author, body, ts);
      return { ok: true, seq: row.head, ts, dup: false } as const;
    });
  }

  /** Look up a stored message by its idempotency key without writing anything. */
  findByKey(author: string, key: string): { room: string; seq: number; ts: number } | undefined {
    const r = this.q('SELECT room_id, seq, ts FROM messages WHERE author = ? AND key = ?').get(
      author,
      key,
    ) as { room_id: string; seq: number; ts: number } | undefined;
    return r ? { room: r.room_id, seq: r.seq, ts: r.ts } : undefined;
  }

  messagesAfter(roomId: string, after: number, limit: number): Message[] {
    const rows = this.q(
      'SELECT seq, key, author, body, ts FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?',
    ).all(roomId, after, limit) as unknown as MsgRow[];
    return rows.map(toMessage);
  }

  tail(roomId: string, n: number): Message[] {
    const rows = this.q(
      'SELECT seq, key, author, body, ts FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?',
    ).all(roomId, n) as unknown as MsgRow[];
    return rows.reverse().map(toMessage);
  }

  /** Up to `limit` messages older than `before`, ascending, plus whether older ones remain. */
  messagesBefore(
    roomId: string,
    before: number,
    limit: number,
  ): { msgs: Message[]; more: boolean } {
    const rows = this.q(
      'SELECT seq, key, author, body, ts FROM messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
    ).all(roomId, before, limit + 1) as unknown as MsgRow[];
    const more = rows.length > limit;
    return { msgs: rows.slice(0, limit).reverse().map(toMessage), more };
  }

  messageCount(roomId: string): number {
    const r = this.q('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?').get(roomId) as {
      n: number;
    };
    return Number(r.n);
  }

  /* -------------------------------- receipts -------------------------------- */

  /** Cursors only move forward and never past the room head. Read implies delivered. */
  advanceCursors(roomId: string, userId: string, delivered?: number, read?: number): CursorChange {
    return this.tx(() => {
      const row = this.q(
        'SELECT m.delivered AS d, m.read AS r, rm.head AS head FROM members m JOIN rooms rm ON rm.id = m.room_id WHERE m.room_id = ? AND m.user_id = ?',
      ).get(roomId, userId) as { d: number; r: number; head: number } | undefined;
      if (!row) return { changed: false, from: 0, to: 0, delivered: 0, read: 0 };
      const newR = Math.max(row.r, Math.min(read ?? 0, row.head));
      const newD = Math.max(row.d, newR, Math.min(delivered ?? 0, row.head));
      if (newR === row.r && newD === row.d) {
        return { changed: false, from: 0, to: 0, delivered: row.d, read: row.r };
      }
      this.q('UPDATE members SET delivered = ?, read = ? WHERE room_id = ? AND user_id = ?').run(
        newD,
        newR,
        roomId,
        userId,
      );
      return {
        changed: true,
        from: Math.min(row.r, row.d),
        to: Math.max(newD, newR),
        delivered: newD,
        read: newR,
      };
    });
  }

  /** Distinct authors (other than `exclude`) with messages in (from, to]. */
  authorsInRange(roomId: string, from: number, to: number, exclude: string): string[] {
    const rows = this.q(
      'SELECT DISTINCT author FROM messages WHERE room_id = ? AND seq > ? AND seq <= ? AND author <> ?',
    ).all(roomId, from, to, exclude) as unknown as { author: string }[];
    return rows.map((r) => r.author);
  }

  /** Users who share at least one room with `userId`. */
  coMemberIds(userId: string): string[] {
    const rows = this.q(
      `SELECT DISTINCT m2.user_id AS id FROM members m1
       JOIN members m2 ON m2.room_id = m1.room_id
       WHERE m1.user_id = ? AND m2.user_id <> ?`,
    ).all(userId, userId) as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  cursorsOf(roomId: string, userId: string): { d: number; r: number } | undefined {
    return this.q(
      'SELECT delivered AS d, read AS r FROM members WHERE room_id = ? AND user_id = ?',
    ).get(roomId, userId) as { d: number; r: number } | undefined;
  }
}

export function generateSecret(): string {
  return randomBytes(32).toString('hex');
}

const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export function generateInvite(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += INVITE_ALPHABET.charAt(b % INVITE_ALPHABET.length);
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}
