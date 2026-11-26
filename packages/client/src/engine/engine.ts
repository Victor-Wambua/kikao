import { LIMITS, PROTOCOL_VERSION, parseServerFrame, ulid } from '@kikao/protocol';
import type {
  ClientFrame,
  Limits,
  Message,
  MsgsFrame,
  RoomInfo,
  ServerFrame,
  UserRef,
} from '@kikao/protocol';
import { Connection, DEFAULT_CONNECTION } from './connection.ts';
import type { ConnState, ConnectionConfig } from './connection.ts';
import { createSimulator } from './netsim.ts';
import type { ProfileSpec, Simulator } from './netsim.ts';
import { DEFAULT_OUTBOX, Outbox } from './outbox.ts';
import type { OutboxConfig } from './outbox.ts';
import { RoomLog } from './roomlog.ts';
import { systemClock } from './types.ts';
import type {
  ChatItem,
  Clock,
  LinkProfile,
  MessageStatus,
  OutboxEntry,
  SocketFactory,
  Stats,
  Storage,
} from './types.ts';

export interface EngineConfig {
  url: string;
  token: string;
  me: UserRef;
  storage: Storage;
  socketFactory: SocketFactory;
  clock?: Clock;
  random?: () => number;
  connection?: Partial<ConnectionConfig>;
  outbox?: Partial<OutboxConfig>;
  /** Give up on a handshake that has not produced `welcome` after this long. */
  welcomeTimeoutMs?: number;
  dataSaver?: boolean;
  /** Simulator profile overrides and reordering, for tests. */
  simProfiles?: Partial<Record<LinkProfile, ProfileSpec>>;
  simAllowReorder?: boolean;
  initialProfile?: LinkProfile;
  newKey?: () => string;
  onAuthError?: () => void;
  /** Re-ask for a replay if the answer has not arrived after this long. */
  syncRetryMs?: number;
  /** Cursor pushes (`recv`/`read`) are coalesced for this long. */
  cursorDebounceMs?: number;
}

export type LinkState = 'online' | 'connecting' | 'offline';

export interface RoomSummary {
  id: string;
  kind: 'channel' | 'dm';
  /** Display title: channel name, or the other person's name for a DM. */
  title: string;
  unread: number;
  lastBody: string | null;
  lastMine: boolean;
  lastTs: number | null;
  /** Messages I wrote that the server has not stored yet. */
  unsent: number;
  typing: string[];
  members: UserRef[];
  /** For DMs: is the other person online. */
  peerOnline: boolean;
  /** Older history exists on the server. */
  hasEarlier: boolean;
}

export interface Snapshot {
  version: number;
  link: LinkState;
  /** Wall-clock time of the next reconnect attempt, when waiting. */
  retryAt: number | null;
  me: UserRef;
  rooms: RoomSummary[];
  online: ReadonlySet<string>;
  stats: Stats;
  dataSaver: boolean;
  profile: LinkProfile;
  /** Total messages across rooms waiting in the outbox. */
  unsent: number;
  ready: boolean;
}

interface RoomState {
  id: string;
  info: RoomInfo;
  log: RoomLog;
  myDelivered: number;
  myRead: number;
  sentDelivered: number;
  sentRead: number;
  peers: Map<string, { d: number; r: number }>;
  syncing: boolean;
  syncTimer: unknown;
  typing: Map<string, unknown>;
  loadingEarlier: boolean;
}

const CACHE_MESSAGES = 400;
const TYPING_TTL_MS = 6000;
const SYNC_RETRY_MS = 3000;

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

export class ChatEngine {
  readonly me: UserRef;
  private readonly cfg: EngineConfig;
  private readonly clock: Clock;
  private readonly storage: Storage;
  private readonly conn: Connection;
  private readonly sim: Simulator;
  private readonly outbox: Outbox;
  private readonly rooms = new Map<string, RoomState>();
  private readonly listeners = new Set<() => void>();
  private readonly newKey: () => string;
  private limits: Limits = LIMITS;
  private online = new Set<string>();
  private ready = false;
  private saver: boolean;
  private version = 0;
  private snap: Snapshot | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private flushTimer: unknown = null;
  private welcomeTimer: unknown = null;
  private cursorTimer: unknown = null;
  private lastTypingSent = new Map<string, number>();
  private pingSentAt = new Map<number, number>();
  private started = false;
  private readonly stats: Stats = {
    bytesIn: 0,
    bytesOut: 0,
    framesIn: 0,
    framesOut: 0,
    reconnects: 0,
    simDropped: 0,
    rttMs: null,
    resends: 0,
  };

  constructor(cfg: EngineConfig) {
    this.cfg = cfg;
    this.me = cfg.me;
    this.clock = cfg.clock ?? systemClock;
    this.storage = cfg.storage;
    this.saver = cfg.dataSaver === true;
    this.newKey = cfg.newKey ?? ulid;
    this.outbox = new Outbox({ ...DEFAULT_OUTBOX, ...cfg.outbox });
    this.sim = createSimulator(cfg.socketFactory, {
      clock: this.clock,
      ...(cfg.random ? { random: cfg.random } : {}),
      ...(cfg.simAllowReorder ? { allowReorder: true } : {}),
      ...(cfg.simProfiles ? { profiles: cfg.simProfiles } : {}),
    });
    if (cfg.initialProfile) this.sim.setProfile(cfg.initialProfile);
    const connCfg = { ...DEFAULT_CONNECTION, ...cfg.connection };
    this.conn = new Connection(
      () => cfg.url,
      this.sim.factory,
      {
        onOpen: () => this.onOpen(),
        onMessage: (d) => this.onData(d),
        onClose: (code) => this.onClosed(code),
        onState: () => this.emit(),
        onPingDue: (n) => this.sendPing(n),
      },
      connCfg,
      this.clock,
      cfg.random ?? Math.random,
    );
    if (this.saver) this.conn.setPingInterval(connCfg.pingIntervalMs * 3);
  }

  /* ----------------------------------------------------------------------- */
  /* lifecycle                                                                */
  /* ----------------------------------------------------------------------- */

  /** Load the offline cache and the outbox from storage. Call before `start`. */
  async init(): Promise<void> {
    const persisted = await this.storage.load();
    this.outbox.load(persisted.outbox);
    for (const rec of persisted.rooms) {
      await this.storage.trim(rec.id, CACHE_MESSAGES);
      const msgs = await this.storage.loadMessages(rec.id, CACHE_MESSAGES);
      this.rooms.set(rec.id, this.makeRoom(rec.info, new RoomLog(msgs, rec.lastSeq)));
    }
    this.emit();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.conn.start();
    this.emit();
  }

  stop(): void {
    this.started = false;
    this.conn.stop();
    this.ready = false;
    this.clearTimer('flushTimer');
    this.clearTimer('welcomeTimer');
    this.clearTimer('cursorTimer');
    this.emit();
  }

  /** Resolves when everything handed to storage so far has been written. */
  flushStorage(): Promise<void> {
    return this.persistChain;
  }

  /** The network came back or the tab became visible: do not wait out the backoff. */
  nudge(): void {
    if (this.conn.state === 'waiting') this.conn.reconnectNow();
    else if (this.conn.state === 'open' && this.ready) this.sendPing(0);
  }

  /* ----------------------------------------------------------------------- */
  /* store subscription                                                       */
  /* ----------------------------------------------------------------------- */

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    this.version++;
    this.snap = null;
    for (const l of [...this.listeners]) l();
  }

  getSnapshot = (): Snapshot => {
    if (this.snap) return this.snap;
    this.stats.reconnects = this.conn.reconnects;
    this.stats.simDropped = this.sim.dropped;
    const state: ConnState = this.conn.state;
    const link: LinkState = this.ready
      ? 'online'
      : state === 'connecting' || state === 'open'
        ? 'connecting'
        : 'offline';
    const rooms = [...this.rooms.values()].map((r) => this.summarize(r));
    rooms.sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.title.localeCompare(b.title));
    this.snap = {
      version: this.version,
      link,
      retryAt: state === 'waiting' ? this.conn.nextRetryAt : null,
      me: this.me,
      rooms,
      online: this.online,
      stats: { ...this.stats },
      dataSaver: this.saver,
      profile: this.sim.profile,
      unsent: this.outbox.unsent,
      ready: this.ready,
    };
    return this.snap;
  };

  /* ----------------------------------------------------------------------- */
  /* read model                                                               */
  /* ----------------------------------------------------------------------- */

  private titleOf(info: RoomInfo): string {
    if (info.kind === 'channel') return info.name ?? 'channel';
    const other = info.members.find((m) => m.id !== this.me.id);
    return other ? other.name : `${this.me.name} (notes to self)`;
  }

  private statusOf(r: RoomState, seq: number): { status: MessageStatus; readBy: number } {
    let delivered = false;
    let readBy = 0;
    for (const p of r.peers.values()) {
      if (p.d >= seq) delivered = true;
      if (p.r >= seq) readBy++;
    }
    if (readBy > 0) return { status: 'read', readBy };
    return { status: delivered ? 'delivered' : 'sent', readBy };
  }

  /** Messages for one room in display order: confirmed by seq, then my unconfirmed ones. */
  items(roomId: string): ChatItem[] {
    const r = this.rooms.get(roomId);
    if (!r) return [];
    const out: ChatItem[] = r.log.messages.map((m) => {
      const mine = m.from === this.me.id;
      const st = mine ? this.statusOf(r, m.seq) : null;
      return {
        key: m.key,
        seq: m.seq,
        from: m.from,
        body: m.body,
        ts: m.ts,
        mine,
        status: st?.status ?? null,
        readBy: st?.readBy ?? 0,
      };
    });
    for (const it of this.outbox.forRoom(roomId)) {
      const e = it.entry;
      out.push({
        key: e.key,
        seq: it.acked?.seq ?? null,
        from: this.me.id,
        body: e.body,
        ts: it.acked?.ts ?? e.createdAt,
        mine: true,
        status: e.state === 'failed' ? 'failed' : it.acked ? 'sent' : 'sending',
        readBy: 0,
        ...(e.failure ? { failure: e.failure } : {}),
      });
    }
    return out;
  }

  private summarize(r: RoomState): RoomSummary {
    const msgs = r.log.messages;
    const last = msgs[msgs.length - 1];
    const queued = this.outbox.forRoom(r.id);
    const lastQueued = queued[queued.length - 1]?.entry;
    const useQueued = lastQueued && (!last || lastQueued.createdAt >= last.ts);
    const floor = Math.max(r.myRead, 0);
    let unread = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m || m.seq <= floor) break;
      if (m.from !== this.me.id) unread++;
    }
    const other =
      r.info.kind === 'dm' ? r.info.members.find((m) => m.id !== this.me.id) : undefined;
    const names = [...r.typing.keys()].map(
      (id) => r.info.members.find((m) => m.id === id)?.name ?? 'Someone',
    );
    return {
      id: r.id,
      kind: r.info.kind,
      title: this.titleOf(r.info),
      unread,
      lastBody: useQueued ? lastQueued.body : (last?.body ?? null),
      lastMine: useQueued ? true : last?.from === this.me.id,
      lastTs: useQueued ? lastQueued.createdAt : (last?.ts ?? null),
      unsent: queued.filter((q) => q.entry.state === 'pending' && !q.acked).length,
      typing: names,
      members: r.info.members,
      peerOnline: other ? this.online.has(other.id) : false,
      hasEarlier: msgs.length > 0 && r.log.oldest > 1,
    };
  }

  /* ----------------------------------------------------------------------- */
  /* actions                                                                  */
  /* ----------------------------------------------------------------------- */

  /** Queue a message. It is written to storage before this returns control to the UI. */
  send(
    roomId: string,
    rawBody: string,
  ): { ok: true; key: string } | { ok: false; reason: 'empty' | 'too_long' | 'no_room' } {
    if (!this.rooms.has(roomId)) return { ok: false, reason: 'no_room' };
    const body = rawBody.trim();
    if (body === '') return { ok: false, reason: 'empty' };
    if (body.length > this.limits.maxBodyChars) return { ok: false, reason: 'too_long' };
    const entry: OutboxEntry = {
      key: this.newKey(),
      room: roomId,
      body,
      createdAt: this.clock.now(),
      state: 'pending',
    };
    this.outbox.add(entry);
    this.persist(() => this.storage.putOutbox(entry));
    this.setTyping(roomId, false);
    this.emit();
    this.flush();
    return { ok: true, key: entry.key };
  }

  /** Remove a message the server refused for good. */
  discard(key: string): void {
    if (this.outbox.remove(key)) {
      this.persist(() => this.storage.deleteOutbox(key));
      this.emit();
    }
  }

  markRead(roomId: string): void {
    const r = this.rooms.get(roomId);
    if (!r) return;
    const head = r.log.lastSeq;
    if (head <= r.myRead && head <= r.myDelivered) return;
    r.myRead = Math.max(r.myRead, head);
    r.myDelivered = Math.max(r.myDelivered, head);
    this.saveRoom(r);
    this.scheduleCursors();
    this.emit();
  }

  setTyping(roomId: string, on: boolean): void {
    if (this.saver || !this.ready) return;
    const now = this.clock.now();
    const last = this.lastTypingSent.get(roomId) ?? 0;
    if (on) {
      // Refresh at most every 3 s while the user keeps typing.
      if (now - last < 3000) return;
      this.lastTypingSent.set(roomId, now);
    } else {
      if (last === 0) return;
      this.lastTypingSent.delete(roomId);
    }
    this.sendFrame({ t: 'typing', room: roomId, on });
  }

  setDataSaver(on: boolean): void {
    if (this.saver === on) return;
    this.saver = on;
    const base = { ...DEFAULT_CONNECTION, ...this.cfg.connection }.pingIntervalMs;
    this.conn.setPingInterval(on ? base * 3 : base);
    if (on) {
      this.online = new Set();
      for (const r of this.rooms.values()) this.clearTyping(r);
      this.sendFrame({ t: 'prefs', saver: true });
    } else {
      // Presence is only sent in the handshake, so reconnect to get it back.
      this.sendFrame({ t: 'prefs', saver: false });
      this.conn.drop();
    }
    this.emit();
  }

  setProfile(p: LinkProfile): void {
    this.sim.setProfile(p);
    if (p !== 'offline') this.conn.reconnectNow();
    this.emit();
  }

  /** Ask for older messages than the oldest one held locally. */
  loadEarlier(roomId: string): void {
    const r = this.rooms.get(roomId);
    if (!r || r.loadingEarlier || r.log.oldest <= 1) return;
    if (this.sendFrame({ t: 'history', room: roomId, before: r.log.oldest })) {
      r.loadingEarlier = true;
      this.emit();
    }
  }

  /** Tell the engine about a room that REST created or joined before the WebSocket push arrives. */
  hasRoom(id: string): boolean {
    return this.rooms.has(id);
  }

  /* ----------------------------------------------------------------------- */
  /* connection events                                                        */
  /* ----------------------------------------------------------------------- */

  private onOpen(): void {
    this.outbox.onConnect();
    const rooms: Record<string, number> = {};
    for (const r of this.rooms.values()) rooms[r.id] = r.log.lastSeq;
    this.sendFrame({
      t: 'hello',
      v: PROTOCOL_VERSION,
      token: this.cfg.token,
      rooms,
      ...(this.saver ? { saver: true } : {}),
    });
    this.clearTimer('welcomeTimer');
    this.welcomeTimer = this.clock.setTimeout(() => {
      this.welcomeTimer = null;
      if (!this.ready) this.conn.drop();
    }, this.cfg.welcomeTimeoutMs ?? 8000);
    this.emit();
  }

  private onClosed(code: number): void {
    this.ready = false;
    this.online = new Set();
    this.clearTimer('welcomeTimer');
    this.lastTypingSent.clear();
    for (const r of this.rooms.values()) {
      r.syncing = false;
      this.clearTimerOf(r, 'syncTimer');
      this.clearTyping(r);
      r.loadingEarlier = false;
    }
    if (code === 4401) {
      this.conn.stop();
      this.cfg.onAuthError?.();
    }
    this.emit();
  }

  private onData(data: string): void {
    this.stats.framesIn++;
    this.stats.bytesIn += utf8(data);
    const parsed = parseServerFrame(data);
    if (!parsed.ok) return;
    try {
      this.handle(parsed.frame);
    } catch (e) {
      console.error('kikao: frame handler failed', e);
    }
  }

  private sendFrame(f: ClientFrame): boolean {
    const data = JSON.stringify(f);
    if (!this.conn.send(data)) return false;
    this.stats.framesOut++;
    this.stats.bytesOut += utf8(data);
    return true;
  }

  private sendPing(n: number): void {
    this.pingSentAt.set(n, this.clock.now());
    if (this.pingSentAt.size > 8) {
      const first = this.pingSentAt.keys().next().value;
      if (first !== undefined) this.pingSentAt.delete(first);
    }
    this.sendFrame({ t: 'ping', n });
  }

  /* ----------------------------------------------------------------------- */
  /* inbound frames                                                           */
  /* ----------------------------------------------------------------------- */

  private handle(f: ServerFrame): void {
    switch (f.t) {
      case 'welcome':
        return this.onWelcome(f);
      case 'msgs':
        return this.onMsgs(f);
      case 'msg':
        return this.onMsg(f.room, f.m);
      case 'ack':
        return this.onAck(f.room, f.key, f.seq, f.ts);
      case 'nack':
        return this.onNack(f.key, f.code, f.retryMs);
      case 'history':
        return this.onHistory(f.room, f.msgs);
      case 'receipt':
        return this.onReceipt(f.room, f.u, f.d, f.r);
      case 'typing':
        return this.onTyping(f.room, f.u, f.on);
      case 'presence':
        if (this.saver) return;
        if (f.on) this.online.add(f.u);
        else this.online.delete(f.u);
        this.online = new Set(this.online);
        this.emit();
        return;
      case 'room':
        return this.onRoom(f.room);
      case 'pong':
        return this.onPong(f.n, f.heads);
      case 'error':
        if (f.code === 'unauthorized') {
          this.conn.stop();
          this.cfg.onAuthError?.();
        }
        return;
    }
  }

  private onWelcome(f: Extract<ServerFrame, { t: 'welcome' }>): void {
    this.clearTimer('welcomeTimer');
    this.limits = f.limits;
    this.online = new Set(f.online ?? []);
    for (const info of f.rooms) this.mergeRoomInfo(info);
    this.ready = true;
    this.conn.markHealthy();
    for (const r of this.rooms.values()) {
      this.scheduleCursorsFor(r);
    }
    this.flush();
    this.emit();
  }

  private mergeRoomInfo(info: RoomInfo): RoomState {
    let r = this.rooms.get(info.id);
    if (!r) {
      r = this.makeRoom(info, new RoomLog());
      this.rooms.set(info.id, r);
    } else {
      r.info = info;
    }
    // Cursors only ever move forward; the larger of the local and server value wins.
    r.sentDelivered = info.delivered;
    r.sentRead = info.read;
    r.myDelivered = Math.max(r.myDelivered, info.delivered);
    r.myRead = Math.max(r.myRead, info.read);
    for (const p of info.peers) {
      const cur = r.peers.get(p.u);
      r.peers.set(p.u, { d: Math.max(cur?.d ?? 0, p.d), r: Math.max(cur?.r ?? 0, p.r) });
    }
    this.saveRoom(r);
    return r;
  }

  private onRoom(info: RoomInfo): void {
    const isNew = !this.rooms.has(info.id);
    const r = this.mergeRoomInfo(info);
    if (isNew && info.head > 0) this.requestSync(r);
    this.emit();
  }

  private onMsgs(f: MsgsFrame): void {
    const r = this.rooms.get(f.room);
    if (!r) return;
    this.clearTimerOf(r, 'syncTimer');
    r.syncing = false;
    const { applied, reset } = r.log.applyReplay(f);
    this.afterApplied(r, applied, reset);
    if (f.more || r.log.hasGap) this.requestSync(r);
  }

  private onMsg(room: string, m: Message): void {
    const r = this.rooms.get(room);
    if (!r) return;
    const res = r.log.applyLive(m);
    if (res.kind === 'buffered') {
      // A frame ahead of a hole: the ones in between are lost or late. Ask for them.
      this.requestSync(r);
      return;
    }
    if (res.kind === 'applied') this.afterApplied(r, res.applied, false);
  }

  private afterApplied(r: RoomState, applied: Message[], reset: boolean): void {
    if (applied.length === 0 && !reset) return;
    for (const m of applied) {
      if (m.from === this.me.id && this.outbox.remove(m.key)) {
        const key = m.key;
        this.persist(() => this.storage.deleteOutbox(key));
      }
      const t = r.typing.get(m.from);
      if (t !== undefined) {
        this.clock.clearTimeout(t);
        r.typing.delete(m.from);
      }
    }
    // Received on this device: tell the server (coalesced) so senders can show "delivered".
    if (r.log.lastSeq > r.myDelivered) {
      r.myDelivered = r.log.lastSeq;
      this.scheduleCursors();
    }
    r.info = { ...r.info, head: Math.max(r.info.head, r.log.lastSeq) };
    const rec = { id: r.id, info: this.infoWithCursors(r), lastSeq: r.log.lastSeq };
    this.persist(() => this.storage.commit(rec, applied, reset));
    this.emit();
  }

  private onAck(room: string, key: string, seq: number, ts: number): void {
    const item = this.outbox.onAck(key, seq, ts);
    if (!item) return; // a retry's duplicate ack, or already reconciled from a replay
    const r = this.rooms.get(room);
    if (!r) return;
    this.persist(() => this.storage.deleteOutbox(key));
    const res = r.log.applyLive({ seq, key, from: this.me.id, body: item.entry.body, ts });
    if (res.kind === 'buffered') {
      // Stored, but earlier messages from others have not reached us yet. Fetch them.
      this.requestSync(r);
    } else {
      this.outbox.remove(key);
      if (res.kind === 'applied') this.afterApplied(r, res.applied, false);
    }
    this.scheduleFlush();
    this.emit();
  }

  private onNack(
    key: string,
    code: Extract<ServerFrame, { t: 'nack' }>['code'],
    retryMs?: number,
  ): void {
    const outcome = this.outbox.onNack(key, code, retryMs, this.clock.now());
    if (outcome === 'failed') {
      const item = this.outbox.get(key);
      if (item) {
        const entry = item.entry;
        this.persist(() => this.storage.putOutbox(entry));
      }
    }
    this.scheduleFlush();
    this.emit();
  }

  private onHistory(room: string, msgs: Message[]): void {
    const r = this.rooms.get(room);
    if (!r) return;
    r.loadingEarlier = false;
    const fresh = r.log.applyHistory(msgs);
    if (fresh.length > 0) {
      const rec = { id: r.id, info: this.infoWithCursors(r), lastSeq: r.log.lastSeq };
      this.persist(() => this.storage.commit(rec, fresh));
    }
    this.emit();
  }

  private onReceipt(room: string, u: string, d: number, rd: number): void {
    const r = this.rooms.get(room);
    if (!r) return;
    if (u === this.me.id) {
      // My other device read something: my unread badge here should clear too.
      r.myDelivered = Math.max(r.myDelivered, d);
      r.myRead = Math.max(r.myRead, rd);
      r.sentDelivered = Math.max(r.sentDelivered, d);
      r.sentRead = Math.max(r.sentRead, rd);
      this.saveRoom(r);
    } else {
      const cur = r.peers.get(u);
      r.peers.set(u, { d: Math.max(cur?.d ?? 0, d), r: Math.max(cur?.r ?? 0, rd) });
    }
    this.emit();
  }

  private onTyping(room: string, u: string, on: boolean): void {
    const r = this.rooms.get(room);
    if (!r || this.saver || u === this.me.id) return;
    const prev = r.typing.get(u);
    if (prev !== undefined) this.clock.clearTimeout(prev);
    if (on) {
      r.typing.set(
        u,
        this.clock.setTimeout(() => {
          r.typing.delete(u);
          this.emit();
        }, TYPING_TTL_MS),
      );
    } else {
      r.typing.delete(u);
    }
    this.emit();
  }

  private onPong(n: number, heads: Record<string, number>): void {
    const sent = this.pingSentAt.get(n);
    if (sent !== undefined) {
      this.stats.rttMs = Math.max(0, this.clock.now() - sent);
      this.pingSentAt.delete(n);
    }
    // The heartbeat doubles as a consistency check: if the server is ahead of me
    // and nothing is already being fetched, a message was lost on the way.
    for (const [id, head] of Object.entries(heads)) {
      const r = this.rooms.get(id);
      if (r && head > r.log.lastSeq) this.requestSync(r);
    }
    this.emit();
  }

  /* ----------------------------------------------------------------------- */
  /* sync, cursors, flushing                                                  */
  /* ----------------------------------------------------------------------- */

  private requestSync(r: RoomState): void {
    if (r.syncing || !this.ready) return;
    if (!this.sendFrame({ t: 'sync', rooms: { [r.id]: r.log.lastSeq } })) return;
    r.syncing = true;
    // If the request or its answer is lost, check again instead of waiting forever.
    r.syncTimer = this.clock.setTimeout(() => {
      r.syncTimer = null;
      r.syncing = false;
      if (r.log.hasGap || r.log.lastSeq < r.info.head) this.requestSync(r);
    }, this.cfg.syncRetryMs ?? SYNC_RETRY_MS);
  }

  private scheduleCursors(): void {
    if (this.cursorTimer !== null) return;
    this.cursorTimer = this.clock.setTimeout(() => {
      this.cursorTimer = null;
      for (const r of this.rooms.values()) this.pushCursors(r);
    }, this.cfg.cursorDebounceMs ?? 400);
  }

  private scheduleCursorsFor(r: RoomState): void {
    if (r.myRead > r.sentRead || r.myDelivered > r.sentDelivered) this.scheduleCursors();
  }

  private pushCursors(r: RoomState): void {
    if (!this.ready) return;
    // `read` implies `delivered`, so one frame covers both.
    if (r.myRead > r.sentRead) {
      if (this.sendFrame({ t: 'read', room: r.id, upTo: r.myRead })) {
        r.sentRead = r.myRead;
        r.sentDelivered = Math.max(r.sentDelivered, r.myRead);
      }
    }
    if (r.myDelivered > r.sentDelivered) {
      if (this.sendFrame({ t: 'recv', room: r.id, upTo: r.myDelivered }))
        r.sentDelivered = r.myDelivered;
    }
  }

  /** Send everything that is due, then arm the timer for the next ack timeout or delayed retry. */
  private flush(): void {
    this.clearTimer('flushTimer');
    if (!this.ready) return;
    const now = this.clock.now();
    for (const due of this.outbox.due(now)) {
      const { entry } = due.item;
      const ok = this.sendFrame({
        t: 'send',
        room: entry.room,
        key: entry.key,
        body: entry.body,
        ...(due.prev ? { prev: due.prev } : {}),
      });
      if (ok && due.isResend) this.stats.resends++;
    }
    this.armFlushTimer();
  }

  /** After an ack or nack a window slot may be free, or a retry may now be scheduled. */
  private scheduleFlush(): void {
    if (!this.ready) return;
    if (this.outbox.hasDue(this.clock.now())) this.flush();
    else this.armFlushTimer();
  }

  private armFlushTimer(): void {
    this.clearTimer('flushTimer');
    const now = this.clock.now();
    const wake = this.outbox.nextWake(now);
    if (wake === null) return;
    this.flushTimer = this.clock.setTimeout(
      () => {
        this.flushTimer = null;
        this.flush();
      },
      Math.max(0, wake - now),
    );
  }

  /* ----------------------------------------------------------------------- */
  /* helpers                                                                  */
  /* ----------------------------------------------------------------------- */

  private makeRoom(info: RoomInfo, log: RoomLog): RoomState {
    const peers = new Map<string, { d: number; r: number }>();
    for (const p of info.peers) peers.set(p.u, { d: p.d, r: p.r });
    return {
      id: info.id,
      info,
      log,
      myDelivered: info.delivered,
      myRead: info.read,
      sentDelivered: info.delivered,
      sentRead: info.read,
      peers,
      syncing: false,
      syncTimer: null,
      typing: new Map(),
      loadingEarlier: false,
    };
  }

  private infoWithCursors(r: RoomState): RoomInfo {
    return {
      ...r.info,
      delivered: r.myDelivered,
      read: r.myRead,
      peers: [...r.peers].map(([u, c]) => ({ u, d: c.d, r: c.r })),
    };
  }

  private saveRoom(r: RoomState): void {
    const rec = { id: r.id, info: this.infoWithCursors(r), lastSeq: r.log.lastSeq };
    // Messages are untouched: commit with an empty list only updates the room record.
    this.persist(() => this.storage.commit(rec, []));
  }

  private persist(fn: () => Promise<void>): void {
    this.persistChain = this.persistChain.then(fn).catch((e: unknown) => {
      console.error('kikao: storage write failed', e);
    });
  }

  private clearTyping(r: RoomState): void {
    for (const h of r.typing.values()) this.clock.clearTimeout(h);
    r.typing.clear();
  }

  private clearTimer(name: 'flushTimer' | 'welcomeTimer' | 'cursorTimer'): void {
    const h = this[name];
    if (h !== null) this.clock.clearTimeout(h);
    this[name] = null;
  }

  private clearTimerOf(r: RoomState, name: 'syncTimer'): void {
    if (r[name] !== null) this.clock.clearTimeout(r[name]);
    r[name] = null;
  }
}
