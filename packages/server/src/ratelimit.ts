/** Token bucket with an injectable clock. `take()` returns 0 on success, else ms until a token is free. */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  take(cost = 1): number {
    const t = this.now();
    const elapsed = Math.max(0, t - this.last);
    this.last = t;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.refillPerSec);
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return 0;
    }
    return Math.ceil(((cost - this.tokens) / this.refillPerSec) * 1000);
  }

  refund(cost = 1): void {
    this.tokens = Math.min(this.capacity, this.tokens + cost);
  }
}

/** One bucket per key (user id, IP), with idle buckets pruned so the map cannot grow forever. */
export class BucketMap {
  private readonly buckets = new Map<string, { bucket: TokenBucket; seen: number }>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string, cost = 1): number {
    let entry = this.buckets.get(key);
    if (!entry) {
      if (this.buckets.size > 10_000) this.prune();
      entry = { bucket: new TokenBucket(this.capacity, this.refillPerSec, this.now), seen: 0 };
      this.buckets.set(key, entry);
    }
    entry.seen = this.now();
    return entry.bucket.take(cost);
  }

  refund(key: string, cost = 1): void {
    this.buckets.get(key)?.bucket.refund(cost);
  }

  private prune(): void {
    const cutoff = this.now() - 10 * 60_000;
    for (const [k, v] of this.buckets) if (v.seen < cutoff) this.buckets.delete(k);
  }
}
