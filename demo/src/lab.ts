/**
 * The network lab: one real Hub on a real Repo (SQLite via sql.js), and several phones, each a real
 * ChatEngine with its own outbox, connected through the engine's own network simulator and a wire
 * that can also lose frames and acknowledgements. Nothing here is a model of the protocol: the
 * frames that cross are the ones the real client and server produce.
 */
import { ChatEngine, MemoryStorage } from '@kikao/client';
import type { EngineConfig, LinkProfile, Snapshot, SocketFactory, SocketLike } from '@kikao/client';
import { ulid } from '@kikao/protocol';
import type { ClientFrame, Message, ServerFrame, UserRef } from '@kikao/protocol';
import { signToken } from '../../packages/server/src/auth.ts';
import { Repo } from '../../packages/server/src/db.ts';
import { Hub } from '../../packages/server/src/hub.ts';
import type { HubStats, Peer, Socket } from '../../packages/server/src/hub.ts';

export type Timing = 'demo' | 'fast';

/** Production defaults: 5 s first retry, 30 s cap. The demo shortens both; the heartbeat stays at 15 s. */
const TIMINGS: Record<Timing, Partial<EngineConfig>> = {
  demo: {
    outbox: { ackTimeoutMs: 2000, maxAckTimeoutMs: 12_000, maxInFlight: 8 },
    cursorDebounceMs: 150,
  },
  fast: {
    connection: {
      backoff: { baseMs: 20, capMs: 200, factor: 2 },
      pingIntervalMs: 400,
      pongTimeoutMs: 300,
      maxMissedPongs: 2,
    },
    outbox: { ackTimeoutMs: 150, maxAckTimeoutMs: 600, maxInFlight: 8 },
    welcomeTimeoutMs: 2000,
    cursorDebounceMs: 20,
    syncRetryMs: 300,
  },
};

export type EventKind =
  | 'send'
  | 'resend'
  | 'ack'
  | 'dup'
  | 'msg'
  | 'replay'
  | 'nack'
  | 'link'
  | 'lost'
  | 'connect'
  | 'minor';

export interface LabEvent {
  id: number;
  at: number;
  who: string;
  kind: EventKind;
  text: string;
}

/** What the wire does to one phone, on top of the engine's own link profile. */
export interface WireControl {
  /** Chance, 0 to 1, that a frame is lost in each direction. */
  loss: number;
  /** Drop every acknowledgement the server sends to this phone. */
  dropAcks: boolean;
}

export interface Phone {
  readonly id: string;
  readonly user: UserRef;
  readonly token: string;
  readonly storage: MemoryStorage;
  readonly wire: WireControl;
  profile: LinkProfile;
  saver: boolean;
  engine: ChatEngine;
  /** Frames per type that reached the server, to tell a first send from a resend. */
  seenKeys: Map<string, number>;
  lastSimDropped: number;
  /** Frames the wire (not the engine's simulator) dropped for this phone. */
  wireLost: number;
  restarts: number;
}

export interface PhoneVerdict {
  id: string;
  state: 'match' | 'behind' | 'queued' | 'offline';
  missing: number;
  queued: number;
  /** Queued messages the server has in fact stored already (the phone has not heard yet). */
  queuedKnown: number;
  duplicates: number;
}

export interface Verdict {
  ok: boolean;
  summary: string;
  phones: PhoneVerdict[];
  serverCount: number;
}

export interface ServerView {
  head: number;
  count: number;
  connections: number;
  stats: HubStats;
  log: Message[];
  names: Map<string, string>;
}

const SEED_USERS = ['Amina', 'Baraka', 'Chebet'] as const;

const SEED_MESSAGES: [number, string][] = [
  [0, 'Standup is at 9:30 today, not 9.'],
  [1, 'Fine by me. The Kisumu delivery left at 7, so I will be on the road until noon.'],
  [2, 'Road signal is bad past Ahero. I will message from the stop.'],
  [0, 'Send the stock count when you can. It can wait until you have a connection.'],
  [2, 'Counted 40 crates of tomatoes and 12 of onions. Will repeat the count after lunch.'],
];

const short = (key: string): string => key.slice(-4);
const clip = (s: string, n = 44): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class Lab {
  readonly phones: Phone[] = [];
  readonly events: LabEvent[] = [];
  readonly general: string;
  version = 0;
  private readonly repo: Repo;
  private readonly hub: Hub;
  private readonly secret: string;
  private readonly timing: Timing;
  private readonly engineOverrides: Partial<EngineConfig>;
  private readonly listeners = new Set<() => void>();
  private nextEvent = 1;
  private readonly t0 = Date.now();
  private disposed = false;
  private seeding = true;
  private seedClock = 0;

  constructor(opts: { timing?: Timing; phones?: number; engine?: Partial<EngineConfig> } = {}) {
    this.engineOverrides = opts.engine ?? {};
    this.timing = opts.timing ?? 'demo';
    this.secret = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const base = Date.now() - 52 * 60_000;
    this.repo = new Repo(':memory:', () =>
      this.seeding ? base + this.seedClock++ * 4 * 60_000 : Date.now(),
    );
    this.hub = new Hub({ repo: this.repo, secret: this.secret, presenceGraceMs: 0 });

    const users = SEED_USERS.slice(0, opts.phones ?? 3).map((name) => {
      const made = this.repo.getOrCreateUser(name);
      if (!made) throw new Error(`seed user ${name} rejected`);
      return made.user;
    });
    const general = this.repo.createChannel('general', null);
    if (!general) throw new Error('#general missing');
    this.general = general.id;
    const all = SEED_USERS.map((n) => this.repo.getOrCreateUser(n)?.user as UserRef);
    for (const [who, body] of SEED_MESSAGES) {
      const author = all[who] as UserRef;
      this.repo.appendMessage(this.general, author.id, ulid(), body);
    }
    this.seeding = false;

    for (const user of users) this.phones.push(this.makePhone(user));
  }

  /* ------------------------------ lifecycle ------------------------------ */

  /** Load every phone's cache and connect it. Resolves when all phones are online. */
  async start(): Promise<void> {
    await Promise.all(this.phones.map((p) => p.engine.init()));
    for (const p of this.phones) p.engine.start();
    this.note(
      'lab',
      'connect',
      'Server started with an empty in-memory database and 5 seeded messages.',
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const p of this.phones) p.engine.stop();
    this.hub.dispose();
    this.repo.close();
    this.listeners.clear();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private notify(): void {
    if (this.disposed) return;
    this.version++;
    for (const l of [...this.listeners]) l();
  }

  private makePhone(user: UserRef): Phone {
    const storage = new MemoryStorage();
    const phone: Phone = {
      id: user.id,
      user,
      token: signToken(this.secret, user),
      storage,
      wire: { loss: 0, dropAcks: false },
      profile: 'normal',
      saver: false,
      engine: undefined as unknown as ChatEngine,
      seenKeys: new Map(),
      lastSimDropped: 0,
      wireLost: 0,
      restarts: 0,
    };
    phone.engine = this.makeEngine(phone);
    return phone;
  }

  private makeEngine(phone: Phone): ChatEngine {
    const engine = new ChatEngine({
      url: 'in-page://hub',
      token: phone.token,
      me: phone.user,
      storage: phone.storage,
      socketFactory: this.socketFactory(phone),
      initialProfile: phone.profile,
      dataSaver: phone.saver,
      ...TIMINGS[this.timing],
      ...this.engineOverrides,
    });
    engine.subscribe(() => this.onEngineChange(phone, engine));
    return engine;
  }

  private onEngineChange(phone: Phone, engine: ChatEngine): void {
    if (this.disposed || engine !== phone.engine) return;
    const snap = engine.getSnapshot();
    const lost = snap.stats.simDropped - phone.lastSimDropped;
    if (lost > 0) {
      phone.lastSimDropped = snap.stats.simDropped;
      this.note(
        phone.user.name,
        'lost',
        `${lost} frame${lost === 1 ? '' : 's'} lost on this phone's link`,
      );
    }
    // The phone's screen is on and #general is open, so what arrives counts as read.
    const room = snap.rooms.find((r) => r.id === this.general);
    if (room && room.unread > 0 && snap.link === 'online') engine.markRead(this.general);
    this.notify();
  }

  /* ------------------------------- the wire ------------------------------- */

  private socketFactory(phone: Phone): SocketFactory {
    return () => {
      let peer: Peer | null = null;
      let alive = false;
      const client: SocketLike = {
        send: () => {
          throw new Error('not open');
        },
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
      };
      const server: Socket = {
        send: (data) => {
          if (!alive) return;
          const frame = JSON.parse(data) as ServerFrame;
          this.tapIn(phone, frame);
          if (phone.wire.dropAcks && frame.t === 'ack') {
            phone.wireLost++;
            this.note(
              phone.user.name,
              'lost',
              `acknowledgement for …${short(frame.key)} dropped on the wire`,
            );
            return;
          }
          if (phone.wire.loss > 0 && Math.random() < phone.wire.loss) {
            phone.wireLost++;
            if (!MINOR_IN.has(frame.t)) {
              this.note(phone.user.name, 'lost', `server ${frame.t} frame lost on the wire`);
            }
            return;
          }
          queueMicrotask(() => {
            if (alive) client.onmessage?.(data);
          });
        },
        buffered: () => 0,
        close: (code, reason) => {
          if (!alive) return;
          alive = false;
          peer = null;
          queueMicrotask(() => client.onclose?.(code, reason ?? ''));
        },
      };
      setTimeout(() => {
        if (this.disposed) return;
        peer = this.hub.connect(server);
        alive = true;
        client.onopen?.();
      }, 0);
      client.send = (data) => {
        if (!alive || !peer) throw new Error('not open');
        const target = peer;
        if (phone.wire.loss > 0 && Math.random() < phone.wire.loss) {
          phone.wireLost++;
          const t = (JSON.parse(data) as ClientFrame).t;
          if (!MINOR_OUT.has(t)) this.note(phone.user.name, 'lost', `${t} frame lost on the wire`);
          return;
        }
        this.tapOut(phone, JSON.parse(data) as ClientFrame);
        queueMicrotask(() => {
          if (alive) target.onMessage(data);
        });
      };
      client.close = () => {
        if (!alive) return;
        alive = false;
        peer?.onClose();
        peer = null;
      };
      return client;
    };
  }

  private tapOut(phone: Phone, f: ClientFrame): void {
    const who = phone.user.name;
    switch (f.t) {
      case 'hello': {
        const seen = Object.values(f.rooms)[0] ?? 0;
        this.note(who, 'connect', `connects to the server, has seen up to #${seen}`);
        return;
      }
      case 'send': {
        const n = (phone.seenKeys.get(f.key) ?? 0) + 1;
        phone.seenKeys.set(f.key, n);
        this.note(
          who,
          n === 1 ? 'send' : 'resend',
          `${n === 1 ? 'sends' : `sends again (copy ${n} to reach the server)`} “${clip(f.body)}”, key …${short(f.key)}`,
        );
        return;
      }
      case 'sync':
        this.note(who, 'connect', 'asks the server for anything it missed');
        return;
      case 'history':
        return;
      default:
        this.note(who, 'minor', `${f.t}`);
    }
  }

  private tapIn(phone: Phone, f: ServerFrame): void {
    const who = phone.user.name;
    switch (f.t) {
      case 'ack':
        if (f.dup) {
          this.note(
            'Server',
            'dup',
            `already had …${short(f.key)}; confirms #${f.seq} again and stores nothing`,
          );
        } else {
          this.note('Server', 'ack', `stored …${short(f.key)} as #${f.seq}`);
        }
        return;
      case 'nack':
        this.note(
          'Server',
          'nack',
          `refuses …${short(f.key)}: ${f.code}${f.retryMs ? `, retry in ${f.retryMs} ms` : ''}`,
        );
        return;
      case 'msg': {
        const name = this.nameOf(f.m.from);
        this.note('Server', 'msg', `forwards #${f.m.seq} from ${name} to ${who}`);
        return;
      }
      case 'msgs': {
        if (f.msgs.length === 0) return;
        const first = f.msgs[0] as Message;
        const last = f.msgs[f.msgs.length - 1] as Message;
        this.note(
          'Server',
          'replay',
          f.msgs.length === 1
            ? `replays #${first.seq} to ${who}`
            : `replays #${first.seq} to #${last.seq} (${f.msgs.length} messages) to ${who}`,
        );
        return;
      }
      case 'welcome':
        this.note('Server', 'connect', `accepts ${who}'s signed token and sends the room list`);
        return;
      default:
        this.note('Server', 'minor', `${f.t}`);
    }
  }

  private nameOf(id: string): string {
    return this.repo.getUser(id)?.name ?? 'someone';
  }

  private note(who: string, kind: EventKind, text: string): void {
    if (this.disposed) return;
    this.events.push({ id: this.nextEvent++, at: Date.now() - this.t0, who, kind, text });
    if (this.events.length > 400) this.events.splice(0, this.events.length - 400);
    this.notify();
  }

  /* ------------------------------- controls ------------------------------- */

  phone(id: string): Phone {
    const p = this.phones.find((x) => x.id === id);
    if (!p) throw new Error(`no phone ${id}`);
    return p;
  }

  send(id: string, text: string): { ok: boolean; reason?: string } {
    const p = this.phone(id);
    const res = p.engine.send(this.general, text);
    this.notify();
    return res.ok ? { ok: true } : { ok: false, reason: res.reason };
  }

  setProfile(id: string, profile: LinkProfile): void {
    const p = this.phone(id);
    if (p.profile === profile) return;
    p.profile = profile;
    p.engine.setProfile(profile);
    const label = {
      normal: 'link set to normal',
      offline: 'link cut: this phone is offline',
      '2g': 'link set to 2G-like (about 800 ms round trip, 10% loss each way)',
      flaky: 'link set to flaky (drops about every 7 s)',
    }[profile];
    this.note(p.user.name, 'link', label);
  }

  setLoss(id: string, loss: number): void {
    const p = this.phone(id);
    p.wire.loss = Math.max(0, Math.min(0.9, loss));
    this.note(p.user.name, 'link', `extra packet loss set to ${Math.round(p.wire.loss * 100)}%`);
  }

  setDropAcks(id: string, on: boolean): void {
    const p = this.phone(id);
    p.wire.dropAcks = on;
    this.note(
      p.user.name,
      'link',
      on ? 'acknowledgements to this phone will be dropped' : 'acknowledgements flow again',
    );
  }

  setSaver(id: string, on: boolean): void {
    const p = this.phone(id);
    p.saver = on;
    p.engine.setDataSaver(on);
    this.note(
      p.user.name,
      'link',
      on ? 'data saver on: no typing or presence traffic' : 'data saver off',
    );
  }

  typing(id: string, on: boolean): void {
    this.phone(id).engine.setTyping(this.general, on);
  }

  /** Close the app and open it again. Only what the storage layer kept survives. */
  async restart(id: string): Promise<void> {
    const p = this.phone(id);
    await p.engine.flushStorage();
    p.engine.stop();
    p.restarts++;
    p.lastSimDropped = 0;
    p.engine = this.makeEngine(p);
    await p.engine.init();
    p.engine.start();
    this.note(
      p.user.name,
      'connect',
      'app restarted: outbox and cached messages reloaded from device storage',
    );
  }

  reset(): void {
    for (const p of this.phones) {
      p.wire.loss = 0;
      p.wire.dropAcks = false;
      this.setProfile(p.id, 'normal');
    }
  }

  /* -------------------------------- readouts -------------------------------- */

  snapshot(id: string): Snapshot {
    return this.phone(id).engine.getSnapshot();
  }

  server(): ServerView {
    const names = new Map<string, string>();
    for (const u of this.repo.listUsers()) names.set(u.id, u.name);
    return {
      head: this.repo.head(this.general),
      count: this.repo.messageCount(this.general),
      connections: this.hub.connections,
      stats: { ...this.hub.stats },
      log: this.repo.tail(this.general, 60),
      names,
    };
  }

  /** Compare each phone's log with the server's, key by key. */
  verdict(): Verdict {
    const all = this.repo.tail(this.general, 100_000);
    const serverKeys = new Set(all.map((m) => m.key));
    const phones: PhoneVerdict[] = this.phones.map((p) => {
      const items = p.engine.items(this.general);
      const stored = items.filter((i) => i.seq !== null);
      const keys = stored.map((i) => i.key);
      const unique = new Set(keys);
      const have = new Set(items.map((i) => i.key));
      const missing = [...serverKeys].filter((k) => !have.has(k)).length;
      const queuedItems = items.filter((i) => i.seq === null);
      const queued = queuedItems.length;
      const queuedKnown = queuedItems.filter((i) => serverKeys.has(i.key)).length;
      const link = p.engine.getSnapshot().link;
      let state: PhoneVerdict['state'] = 'match';
      if (link !== 'online') state = 'offline';
      else if (missing > 0) state = 'behind';
      else if (queued > 0) state = 'queued';
      return {
        id: p.id,
        state,
        missing,
        queued,
        queuedKnown,
        duplicates: keys.length - unique.size,
      };
    });
    const dupes = phones.reduce((n, p) => n + p.duplicates, 0);
    const waiting = phones.filter((p) => p.state !== 'match');
    const nameOf = (id: string) => this.phone(id).user.name;
    let summary: string;
    if (dupes > 0)
      summary = `${dupes} duplicate message${dupes === 1 ? '' : 's'} on a phone. This should never happen.`;
    else if (waiting.length === 0) {
      summary = `All ${phones.length} phones show the same ${all.length} messages as the server, each once.`;
    } else {
      const parts = waiting.map((p) => {
        const name = nameOf(p.id);
        if (p.state === 'offline') return `${name} is offline`;
        if (p.state === 'behind') return `${name} is missing ${p.missing}`;
        if (p.queuedKnown === p.queued) {
          return `${name} is waiting to hear that ${p.queued === 1 ? 'a message' : `${p.queued} messages`} reached the server (already stored there)`;
        }
        return `${name} has ${p.queued} waiting to send`;
      });
      summary = `Not converged yet: ${parts.join('; ')}.`;
    }
    return { ok: dupes === 0 && waiting.length === 0, summary, phones, serverCount: all.length };
  }
}

const MINOR_IN = new Set(['pong', 'presence', 'typing', 'receipt']);
const MINOR_OUT = new Set(['ping', 'typing', 'recv', 'read', 'prefs']);
