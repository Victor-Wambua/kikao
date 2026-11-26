import type { Clock, LinkProfile, SocketFactory, SocketLike } from './types.ts';
import { systemClock } from './types.ts';

export interface ProfileSpec {
  /** One-way latency, ms. A round trip is about twice this. */
  latencyMs: number;
  jitterMs: number;
  /** Probability each frame is silently lost, per direction. */
  loss: number;
  /** Mean ms between forced disconnects; 0 = never. */
  dropEveryMs: number;
  /** Connection attempts always fail. */
  blocked: boolean;
}

export const PROFILES: Record<LinkProfile, ProfileSpec> = {
  normal: { latencyMs: 0, jitterMs: 0, loss: 0, dropEveryMs: 0, blocked: false },
  offline: { latencyMs: 0, jitterMs: 0, loss: 0, dropEveryMs: 0, blocked: true },
  // About 800 ms round trip, one frame in ten vanishes in each direction.
  '2g': { latencyMs: 400, jitterMs: 120, loss: 0.1, dropEveryMs: 0, blocked: false },
  flaky: { latencyMs: 60, jitterMs: 40, loss: 0, dropEveryMs: 7000, blocked: false },
};

export interface SimOptions {
  clock?: Clock;
  random?: () => number;
  /** Allow jitter to reorder frames (real TCP does not; this exists to test the ordering logic). */
  allowReorder?: boolean;
  /** Override the built-in profiles (tests use short delays). */
  profiles?: Partial<Record<LinkProfile, ProfileSpec>>;
}

export interface Simulator {
  factory: SocketFactory;
  readonly profile: LinkProfile;
  setProfile(p: LinkProfile): void;
  readonly dropped: number;
}

/**
 * Wraps a socket factory so the whole transport can be degraded on demand:
 * offline (every connection fails and open ones are cut), a 2G-like link (latency, jitter and
 * frame loss in both directions) or a flaky link (random disconnects). It sits between the
 * Connection and the real socket, so the code under test cannot tell the difference.
 */
export function createSimulator(inner: SocketFactory, opts: SimOptions = {}): Simulator {
  const clock = opts.clock ?? systemClock;
  const random = opts.random ?? Math.random;
  const specs = { ...PROFILES, ...opts.profiles };
  let profile: LinkProfile = 'normal';
  let dropped = 0;
  const live = new Set<{ cut(): void; arm(): void }>();

  const spec = (): ProfileSpec => specs[profile];

  const delayFor = (): number => {
    const s = spec();
    return Math.max(0, Math.round(s.latencyMs + (random() * 2 - 1) * s.jitterMs));
  };

  const factory: SocketFactory = (url) => {
    const facade: SocketLike = {
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
    };
    let real: SocketLike | null = null;
    let closed = false;
    let lastIn = 0;
    let lastOut = 0;
    let dropTimer: unknown = null;
    const timers = new Set<unknown>();

    const later = (fn: () => void, ms: number) => {
      const h = clock.setTimeout(() => {
        timers.delete(h);
        if (!closed) fn();
      }, ms);
      timers.add(h);
    };

    const fireClose = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      live.delete(handle);
      for (const h of timers) clock.clearTimeout(h);
      timers.clear();
      if (dropTimer !== null) clock.clearTimeout(dropTimer);
      const r = real;
      real = null;
      if (r) {
        r.onopen = r.onmessage = r.onclose = null;
        try {
          r.close(1000, 'sim');
        } catch {
          /* ignore */
        }
      }
      facade.onclose?.(code, reason);
    };

    const arm = () => {
      if (dropTimer !== null) clock.clearTimeout(dropTimer);
      dropTimer = null;
      const mean = spec().dropEveryMs;
      if (mean > 0) {
        dropTimer = clock.setTimeout(
          () => fireClose(1006, 'sim: link dropped'),
          mean * (0.5 + random()),
        );
      }
    };
    const handle = { cut: () => fireClose(1006, 'sim: offline'), arm };
    live.add(handle);

    const schedule = (kind: 'in' | 'out', fn: () => void) => {
      const s = spec();
      if (s.loss > 0 && random() < s.loss) {
        dropped++;
        return;
      }
      let at = clock.now() + delayFor();
      if (!opts.allowReorder) {
        if (kind === 'in') at = lastIn = Math.max(lastIn, at);
        else at = lastOut = Math.max(lastOut, at);
      }
      const wait = at - clock.now();
      if (wait <= 0) fn();
      else later(fn, wait);
    };

    if (spec().blocked) {
      later(() => fireClose(1006, 'sim: offline'), 0);
      facade.send = () => {
        throw new Error('not open');
      };
      return facade;
    }

    // Opening a connection takes one round trip of simulated latency.
    later(() => {
      real = inner(url);
      real.onopen = () => {
        if (closed) return;
        arm();
        facade.onopen?.();
      };
      real.onmessage = (data) => {
        schedule('in', () => facade.onmessage?.(data));
      };
      real.onclose = (code, reason) => fireClose(code, reason);
    }, delayFor() * 2);

    facade.send = (data) => {
      if (closed || !real) throw new Error('not open');
      schedule('out', () => {
        try {
          real?.send(data);
        } catch {
          /* socket went away while the frame was in flight */
        }
      });
    };
    facade.close = () => fireClose(1000, 'client close');
    return facade;
  };

  return {
    factory,
    get profile() {
      return profile;
    },
    get dropped() {
      return dropped;
    },
    setProfile(p) {
      profile = p;
      for (const h of [...live]) {
        if (spec().blocked) h.cut();
        else h.arm();
      }
    },
  };
}
