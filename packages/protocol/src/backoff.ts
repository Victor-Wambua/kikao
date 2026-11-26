export interface BackoffConfig {
  /** First retry ceiling, ms. */
  baseMs: number;
  /** Maximum ceiling, ms. */
  capMs: number;
  factor: number;
}

export const DEFAULT_BACKOFF: BackoffConfig = { baseMs: 500, capMs: 30_000, factor: 2 };

/** The un-jittered ceiling for attempt n (0-based): min(cap, base * factor^n). */
export function backoffCeiling(attempt: number, cfg: BackoffConfig = DEFAULT_BACKOFF): number {
  const raw = cfg.baseMs * Math.pow(cfg.factor, Math.max(0, attempt));
  return Math.min(cfg.capMs, raw);
}

/**
 * "Equal jitter": half of the ceiling is guaranteed, the other half is random.
 * Guaranteed floor stops a crowd of clients from retrying instantly; the random half
 * spreads them out so a server restart is not followed by a thundering herd.
 * Result is always in [ceiling/2, ceiling].
 */
export function backoffDelay(
  attempt: number,
  cfg: BackoffConfig = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  const ceiling = backoffCeiling(attempt, cfg);
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}
