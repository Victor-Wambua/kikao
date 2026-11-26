import { DEFAULT_BACKOFF, backoffDelay } from '@kikao/protocol';
import type { BackoffConfig } from '@kikao/protocol';
import type { Clock, SocketFactory, SocketLike } from './types.ts';
import { systemClock } from './types.ts';

export type ConnState = 'idle' | 'connecting' | 'open' | 'waiting';

export interface ConnectionConfig {
  backoff: BackoffConfig;
  /** Send an app-level ping this often while open. */
  pingIntervalMs: number;
  /** A ping unanswered this long counts as a miss. */
  pongTimeoutMs: number;
  /** Misses in a row before the link is declared half-open and torn down. */
  maxMissedPongs: number;
}

export const DEFAULT_CONNECTION: ConnectionConfig = {
  backoff: DEFAULT_BACKOFF,
  pingIntervalMs: 15_000,
  pongTimeoutMs: 6_000,
  maxMissedPongs: 2,
};

export interface ConnectionHandlers {
  onOpen(): void;
  onMessage(data: string): void;
  onClose(code: number): void;
  onState(state: ConnState): void;
  /** App-level heartbeat. The connection only schedules it; the owner builds the frame. */
  onPingDue(n: number): void;
}

/**
 * One logical connection that reconnects forever.
 *
 * - Reconnects use exponential backoff with jitter; the attempt counter resets only after
 *   the owner calls `markHealthy()` (a completed handshake), so a server that accepts the
 *   TCP connection and then drops it still gets backed off.
 * - Half-open links (the socket says "open", nothing arrives) are caught by the heartbeat:
 *   after `maxMissedPongs` unanswered pings the socket is abandoned and replaced.
 * - Every socket gets a generation number so late events from an abandoned socket are ignored.
 */
export class Connection {
  state: ConnState = 'idle';
  attempt = 0;
  nextRetryAt: number | null = null;
  reconnects = 0;

  private socket: SocketLike | null = null;
  private generation = 0;
  private retryTimer: unknown = null;
  private pingTimer: unknown = null;
  private pongTimer: unknown = null;
  private missed = 0;
  private pingN = 0;
  private running = false;
  private pingIntervalMs: number;

  constructor(
    private readonly url: () => string,
    private readonly factory: SocketFactory,
    private readonly handlers: ConnectionHandlers,
    private readonly cfg: ConnectionConfig = DEFAULT_CONNECTION,
    private readonly clock: Clock = systemClock,
    private readonly random: () => number = Math.random,
  ) {
    this.pingIntervalMs = cfg.pingIntervalMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop(): void {
    this.running = false;
    this.teardown();
    this.clearRetry();
    this.setState('idle');
  }

  /** Slow or speed up the heartbeat (data saver). Takes effect from the next ping. */
  setPingInterval(ms: number): void {
    this.pingIntervalMs = ms;
  }

  send(data: string): boolean {
    if (this.state !== 'open' || !this.socket) return false;
    try {
      this.socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /** The handshake completed: the next failure starts the backoff schedule from zero again. */
  markHealthy(): void {
    this.attempt = 0;
    this.missed = 0;
    this.schedulePing();
  }

  /** Something changed (network back, tab visible): skip the wait and try now. */
  reconnectNow(): void {
    if (!this.running) return;
    if (this.state === 'waiting') {
      this.clearRetry();
      this.open();
    }
  }

  /** Drop the current socket and reconnect through the normal backoff path. */
  drop(): void {
    if (!this.running || this.state === 'idle') return;
    this.lost(0);
  }

  /** Any inbound frame proves the link is alive. */
  noteInbound(): void {
    this.missed = 0;
    this.clearPong();
  }

  private open(): void {
    this.clearRetry();
    this.nextRetryAt = null;
    const gen = ++this.generation;
    this.setState('connecting');
    let socket: SocketLike;
    try {
      socket = this.factory(this.url());
    } catch {
      this.lost(gen);
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (gen !== this.generation) return;
      this.setState('open');
      this.handlers.onOpen();
    };
    socket.onmessage = (data) => {
      if (gen !== this.generation) return;
      this.noteInbound();
      this.handlers.onMessage(data);
    };
    socket.onclose = (code) => {
      if (gen !== this.generation) return;
      this.lost(gen, code);
    };
  }

  private lost(gen: number, code = 1006): void {
    if (gen !== 0 && gen !== this.generation) return;
    this.teardown();
    if (!this.running) return;
    this.handlers.onClose(code);
    const delay = backoffDelay(this.attempt, this.cfg.backoff, this.random);
    this.attempt++;
    this.reconnects++;
    this.nextRetryAt = this.clock.now() + delay;
    this.setState('waiting');
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      if (this.running) this.open();
    }, delay);
  }

  private teardown(): void {
    this.generation++;
    this.clearPing();
    this.clearPong();
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = null;
      try {
        s.close(1000, 'bye');
      } catch {
        /* already closed */
      }
    }
  }

  private schedulePing(): void {
    this.clearPing();
    this.pingTimer = this.clock.setTimeout(() => this.ping(), this.pingIntervalMs);
  }

  private ping(): void {
    if (this.state !== 'open') return;
    this.clearPing();
    this.handlers.onPingDue(++this.pingN);
    this.clearPong();
    this.pongTimer = this.clock.setTimeout(() => {
      this.pongTimer = null;
      this.missed++;
      if (this.missed >= this.cfg.maxMissedPongs) {
        this.lost(this.generation);
      } else {
        this.ping();
      }
    }, this.cfg.pongTimeoutMs);
    this.pingTimer = this.clock.setTimeout(() => this.ping(), this.pingIntervalMs);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
  private clearPing(): void {
    if (this.pingTimer !== null) this.clock.clearTimeout(this.pingTimer);
    this.pingTimer = null;
  }
  private clearPong(): void {
    if (this.pongTimer !== null) this.clock.clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private setState(s: ConnState): void {
    if (this.state === s) return;
    this.state = s;
    this.handlers.onState(s);
  }
}
