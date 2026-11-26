/**
 * ULID: 48-bit millisecond timestamp + 80 bits of randomness, Crockford base32.
 * Used as the client-generated idempotency key: unique without coordination and
 * sortable by creation time. Monotonic within one generator, so two keys made in
 * the same millisecond still sort in creation order.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LEN = 10;
const RAND_LEN = 16;

export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID_RE.test(value);
}

export type RandomBytes = (n: number) => Uint8Array;

const defaultRandom: RandomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

function encodeTime(ms: number): string {
  let out = '';
  let t = ms;
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET.charAt(t % 32) + out;
    t = Math.floor(t / 32);
  }
  return out;
}

export function decodeUlidTime(id: string): number {
  let t = 0;
  for (let i = 0; i < TIME_LEN; i++) t = t * 32 + ALPHABET.indexOf(id.charAt(i));
  return t;
}

export function createUlidGenerator(
  now: () => number = Date.now,
  random: RandomBytes = defaultRandom,
): () => string {
  let lastTime = -1;
  let lastRand: number[] = [];

  const fresh = (): number[] => Array.from(random(RAND_LEN), (b) => b % 32);

  return () => {
    const time = now();
    if (time > lastTime) {
      lastTime = time;
      lastRand = fresh();
    } else {
      // Same millisecond (or clock stepped back): increment the random part.
      let i = RAND_LEN - 1;
      while (i >= 0) {
        const v = lastRand[i] ?? 0;
        if (v < 31) {
          lastRand[i] = v + 1;
          break;
        }
        lastRand[i] = 0;
        i--;
      }
      if (i < 0) {
        // Overflow of 80 bits is practically unreachable; start a new millisecond.
        lastTime += 1;
        lastRand = fresh();
      }
    }
    return encodeTime(lastTime) + lastRand.map((v) => ALPHABET.charAt(v)).join('');
  };
}

const shared = createUlidGenerator();
/** Process-wide generator. */
export const ulid = (): string => shared();
