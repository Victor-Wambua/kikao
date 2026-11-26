import { CLOSE, LIMITS, PROTOCOL_VERSION, parseClientFrame } from '@kikao/protocol';
import type {
  ClientFrame,
  HelloFrame,
  Limits,
  NackCode,
  ServerFrame,
  UserRef,
} from '@kikao/protocol';
import { verifyToken } from './auth.ts';
import type { Repo } from './db.ts';
import { BucketMap, TokenBucket } from './ratelimit.ts';

/** The slice of a WebSocket the hub needs. Lets tests drive the hub without a network. */
export interface Socket {
  send(data: string): void;
  /** Bytes queued but not yet written to the network. */
  buffered(): number;
  close(code: number, reason?: string): void;
}

export interface HubOptions {
  repo: Repo;
  secret: string;
  now?: () => number;
  limits?: Limits;
  /** Above this many buffered bytes, ephemeral frames (typing, presence) are dropped. */
  ephemeralWaterMark?: number;
  /** Above this, the consumer is too slow: disconnect it. It replays from `last_seq`. */
  highWaterMark?: number;
  /** How long a user must be gone before others see them go offline. */
  presenceGraceMs?: number;
  log?: (msg: string) => void;
}

interface Session {
  id: number;
  sock: Socket;
  user: UserRef;
  saver: boolean;
  typingBucket: TokenBucket;
}

export interface HubStats {
  framesIn: number;
  framesOut: number;
  messagesStored: number;
  duplicatesAbsorbed: number;
  nacks: number;
  ephemeralDropped: number;
  slowConsumersDropped: number;
}

export interface Peer {
  onMessage(raw: string): void;
  onClose(): void;
}

export class Hub {
  readonly stats: HubStats = {
    framesIn: 0,
    framesOut: 0,
    messagesStored: 0,
    duplicatesAbsorbed: 0,
    nacks: 0,
    ephemeralDropped: 0,
    slowConsumersDropped: 0,
  };

  private readonly repo: Repo;
  private readonly secret: string;
  private readonly now: () => number;
  private readonly limits: Limits;
  private readonly ephemeralWater: number;
  private readonly highWater: number;
  private readonly presenceGraceMs: number;
  private readonly log: (msg: string) => void;
  private readonly byUser = new Map<string, Set<Session>>();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  private readonly sendBuckets: BucketMap;
  private nextId = 1;
  private disposed = false;

  constructor(opts: HubOptions) {
    this.repo = opts.repo;
    this.secret = opts.secret;
    this.now = opts.now ?? Date.now;
    this.limits = opts.limits ?? LIMITS;
    this.ephemeralWater = opts.ephemeralWaterMark ?? 64 * 1024;
    this.highWater = opts.highWaterMark ?? 1024 * 1024;
    this.presenceGraceMs = opts.presenceGraceMs ?? 5000;
    this.log = opts.log ?? (() => undefined);
    this.sendBuckets = new BucketMap(this.limits.sendBurst, this.limits.sendPerSec, this.now);
  }

  get connections(): number {
    let n = 0;
    for (const set of this.byUser.values()) n += set.size;
    return n;
  }

  isOnline(userId: string): boolean {
    return (this.byUser.get(userId)?.size ?? 0) > 0;
  }

  /** Register a raw socket. The first frame it sends must be a valid `hello`. */
  connect(sock: Socket): Peer {
    let session: Session | null = null;
    const frameBucket = new TokenBucket(100, 100, this.now);

    return {
      onMessage: (raw) => {
        if (this.disposed) return;
        this.stats.framesIn++;
        if (frameBucket.take() > 0) {
          sock.close(CLOSE.tooFast, 'too many frames');
          return;
        }
        const parsed = parseClientFrame(raw);
        if (!parsed.ok) {
          this.rawSend(sock, { t: 'error', code: parsed.code, message: parsed.message });
          if (!session) sock.close(CLOSE.policy, 'bad hello');
          return;
        }
        try {
          if (!session) {
            if (parsed.frame.t !== 'hello') {
              this.rawSend(sock, { t: 'error', code: 'hello_first', message: 'send hello first' });
              sock.close(CLOSE.policy, 'hello first');
              return;
            }
            session = this.handleHello(sock, parsed.frame);
            return;
          }
          this.dispatch(session, parsed.frame);
        } catch (e) {
          this.log(`handler error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
          this.rawSend(sock, { t: 'error', code: 'internal', message: 'internal error' });
        }
      },
      onClose: () => {
        if (this.disposed) return;
        if (session) this.dropSession(session);
        session = null;
      },
    };
  }

  /* ------------------------------ lifecycle ------------------------------ */

  private handleHello(sock: Socket, hello: HelloFrame): Session | null {
    const claims = verifyToken(this.secret, hello.token, this.now());
    const user = claims ? this.repo.getUser(claims.uid) : undefined;
    if (!claims || !user) {
      this.rawSend(sock, { t: 'error', code: 'unauthorized', message: 'sign in again' });
      sock.close(CLOSE.unauthorized, 'unauthorized');
      return null;
    }
    const existing = this.byUser.get(user.id);
    if (existing && existing.size >= 10) {
      this.rawSend(sock, { t: 'error', code: 'too_many_devices', message: 'too many connections' });
      sock.close(CLOSE.policy, 'too many connections');
      return null;
    }

    const session: Session = {
      id: this.nextId++,
      sock,
      user,
      saver: hello.saver === true,
      typingBucket: new TokenBucket(5, 2, this.now),
    };
    const wasOnline = this.isOnline(user.id);
    this.cancelOffline(user.id);
    let set = this.byUser.get(user.id);
    if (!set) this.byUser.set(user.id, (set = new Set()));
    set.add(session);

    const roomIds = this.repo.roomIdsForUser(user.id);
    const rooms = roomIds.flatMap((id) => {
      const info = this.repo.roomInfo(id, user.id);
      return info ? [info] : [];
    });
    this.send(session, {
      t: 'welcome',
      v: PROTOCOL_VERSION,
      me: user,
      rooms,
      ...(session.saver
        ? {}
        : { online: this.repo.coMemberIds(user.id).filter((id) => this.isOnline(id)) }),
      limits: this.limits,
      now: this.now(),
    });
    for (const id of roomIds) this.replay(session, id, hello.rooms[id] ?? 0);
    if (!wasOnline) this.announce(user.id, true);
    return session;
  }

  private dropSession(session: Session): void {
    const set = this.byUser.get(session.user.id);
    if (!set) return;
    set.delete(session);
    if (set.size > 0) return;
    this.byUser.delete(session.user.id);
    if (this.presenceGraceMs <= 0) {
      this.announce(session.user.id, false);
      return;
    }
    const timer = setTimeout(() => {
      this.offlineTimers.delete(session.user.id);
      if (!this.isOnline(session.user.id)) this.announce(session.user.id, false);
    }, this.presenceGraceMs);
    timer.unref();
    this.offlineTimers.set(session.user.id, timer);
  }

  private cancelOffline(userId: string): void {
    const t = this.offlineTimers.get(userId);
    if (t) {
      clearTimeout(t);
      this.offlineTimers.delete(userId);
    }
  }

  /** Stop timers; used on shutdown. */
  dispose(): void {
    this.disposed = true;
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
  }

  /* ------------------------------ dispatch ------------------------------ */

  private dispatch(s: Session, f: ClientFrame): void {
    switch (f.t) {
      case 'hello':
        this.send(s, { t: 'error', code: 'already_authenticated', message: 'hello already sent' });
        return;
      case 'send':
        this.handleSend(s, f.room, f.key, f.body, f.prev);
        return;
      case 'sync':
        for (const [room, last] of Object.entries(f.rooms)) {
          if (this.repo.isMember(room, s.user.id)) this.replay(s, room, last);
        }
        return;
      case 'history': {
        if (!this.repo.isMember(f.room, s.user.id)) return;
        const limit = Math.min(f.limit ?? this.limits.historyPage, this.limits.historyPage);
        const { msgs, more } = this.repo.messagesBefore(f.room, f.before, limit);
        this.send(s, { t: 'history', room: f.room, msgs, more });
        return;
      }
      case 'recv':
        this.handleCursor(s, f.room, f.upTo, undefined);
        return;
      case 'read':
        this.handleCursor(s, f.room, undefined, f.upTo);
        return;
      case 'typing':
        this.handleTyping(s, f.room, f.on);
        return;
      case 'prefs':
        s.saver = f.saver;
        return;
      case 'ping':
        this.send(s, { t: 'pong', n: f.n, heads: this.repo.headsForUser(s.user.id) });
        return;
    }
  }

  /* -------------------------------- messages -------------------------------- */

  private nack(s: Session, room: string, key: string, code: NackCode, retryMs?: number): void {
    this.stats.nacks++;
    this.send(s, { t: 'nack', room, key, code, ...(retryMs !== undefined ? { retryMs } : {}) });
  }

  private handleSend(s: Session, room: string, key: string, body: string, prev?: string): void {
    if (body.length > this.limits.maxBodyChars) return this.nack(s, room, key, 'too_large');
    // eslint-disable-next-line no-control-regex
    if (body.trim() === '' || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)) {
      return this.nack(s, room, key, 'invalid');
    }
    // Only a message that would really be stored costs a rate-limit token. Retries of a stored
    // message and "your earlier message has not arrived yet" refusals are free, otherwise a lossy
    // link would burn its own allowance on resends and starve itself.
    const known = this.repo.findByKey(s.user.id, key);
    let charged = false;
    if (!known) {
      const wait = this.sendBuckets.take(s.user.id);
      if (wait > 0) return this.nack(s, room, key, 'rate_limited', wait);
      charged = true;
    }
    const result = this.repo.appendMessage(room, s.user.id, key, body, prev);
    if (!result.ok) {
      if (charged) this.sendBuckets.refund(s.user.id);
      // `gap` is transient (the earlier message is still on its way); the rest are final.
      return this.nack(s, room, key, result.code, result.code === 'gap' ? 150 : undefined);
    }
    this.send(s, {
      t: 'ack',
      room,
      key,
      seq: result.seq,
      ts: result.ts,
      ...(result.dup ? { dup: true as const } : {}),
    });
    if (result.dup) {
      this.stats.duplicatesAbsorbed++;
      return;
    }
    this.stats.messagesStored++;
    const frame: ServerFrame = {
      t: 'msg',
      room,
      m: { seq: result.seq, key, from: s.user.id, body, ts: result.ts },
    };
    for (const memberId of this.repo.memberIds(room)) {
      for (const other of this.byUser.get(memberId) ?? []) {
        if (other !== s) this.send(other, frame);
      }
    }
  }

  private replay(s: Session, room: string, last: number): void {
    const head = this.repo.head(room);
    if (last === head) return;
    if (last > head || head - last > this.limits.replayMax) {
      // Too far behind (or the server lost history): send the tail and tell the client to restart.
      const msgs = this.repo.tail(room, this.limits.historyTail);
      this.send(s, { t: 'msgs', room, base: head - msgs.length, msgs, more: false, reset: true });
      return;
    }
    const msgs = this.repo.messagesAfter(room, last, this.limits.replayPage);
    this.send(s, { t: 'msgs', room, base: last, msgs, more: last + msgs.length < head });
  }

  /* -------------------------------- receipts -------------------------------- */

  private handleCursor(s: Session, room: string, delivered?: number, read?: number): void {
    const change = this.repo.advanceCursors(room, s.user.id, delivered, read);
    if (!change.changed) return;
    const frame: ServerFrame = {
      t: 'receipt',
      room,
      u: s.user.id,
      d: change.delivered,
      r: change.read,
    };
    // Only people whose messages this cursor newly covers need to hear about it,
    // plus my own other devices (so unread badges agree everywhere).
    const targets = new Set(this.repo.authorsInRange(room, change.from, change.to, s.user.id));
    targets.add(s.user.id);
    for (const uid of targets) {
      for (const other of this.byUser.get(uid) ?? []) {
        if (other !== s) this.send(other, frame);
      }
    }
  }

  /* ------------------------------ ephemeral state ------------------------------ */

  private handleTyping(s: Session, room: string, on: boolean): void {
    if (s.saver || !this.repo.isMember(room, s.user.id)) return;
    if (s.typingBucket.take() > 0) return;
    const frame: ServerFrame = { t: 'typing', room, u: s.user.id, on };
    for (const memberId of this.repo.memberIds(room)) {
      if (memberId === s.user.id) continue;
      for (const other of this.byUser.get(memberId) ?? []) {
        if (!other.saver) this.send(other, frame, true);
      }
    }
  }

  private announce(userId: string, on: boolean): void {
    const frame: ServerFrame = { t: 'presence', u: userId, on };
    for (const uid of this.repo.coMemberIds(userId)) {
      for (const other of this.byUser.get(uid) ?? []) {
        if (!other.saver) this.send(other, frame, true);
      }
    }
  }

  /** Called by the REST layer when a room is created, joined or a DM opens. */
  roomChanged(roomId: string): void {
    for (const memberId of this.repo.memberIds(roomId)) {
      const sessions = this.byUser.get(memberId);
      if (!sessions || sessions.size === 0) continue;
      const info = this.repo.roomInfo(roomId, memberId);
      if (!info) continue;
      for (const sess of sessions) this.send(sess, { t: 'room', room: info });
    }
  }

  /* ------------------------------- transport ------------------------------- */

  private rawSend(sock: Socket, frame: ServerFrame): void {
    this.stats.framesOut++;
    sock.send(JSON.stringify(frame));
  }

  /**
   * Backpressure policy:
   *  - ephemeral frames (typing, presence) are dropped when the socket is backed up;
   *  - durable frames are never dropped silently: a consumer that falls too far behind is
   *    disconnected, and it recovers by replaying from its `last_seq`.
   */
  private send(s: Session, frame: ServerFrame, ephemeral = false): void {
    const buffered = s.sock.buffered();
    if (ephemeral) {
      if (buffered > this.ephemeralWater) {
        this.stats.ephemeralDropped++;
        return;
      }
    } else if (buffered > this.highWater) {
      this.stats.slowConsumersDropped++;
      s.sock.close(CLOSE.slowConsumer, 'slow consumer');
      return;
    }
    this.rawSend(s.sock, frame);
  }
}
