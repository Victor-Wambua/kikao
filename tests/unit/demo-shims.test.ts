import { createHash, createHmac as nodeHmac, timingSafeEqual as nodeSafeEqual } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Buffer as ShimBuffer } from '../../demo/shims/buffer.ts';
import { createHmac, sha256, timingSafeEqual } from '../../demo/shims/crypto.ts';

const bytes = (n: number, seed: number): Uint8Array => {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
};

describe('demo crypto shim matches node:crypto', () => {
  it('computes SHA-256 for lengths around the block boundaries', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000]) {
      const data = bytes(n, n + 1);
      expect(Buffer.from(sha256(data)).toString('hex')).toBe(
        createHash('sha256').update(data).digest('hex'),
      );
    }
  });

  it('computes HMAC-SHA256 like Node, including keys longer than a block', () => {
    for (const keyLen of [0, 5, 32, 64, 65, 200]) {
      for (const msgLen of [0, 3, 64, 200]) {
        const key = bytes(keyLen, 7);
        const msg = bytes(msgLen, 9);
        const want = nodeHmac('sha256', key).update(msg).digest('base64url');
        expect(createHmac('sha256', key).update(msg).digest('base64url')).toBe(want);
      }
    }
    const text = nodeHmac('sha256', 'secret').update('v1.payload').digest('hex');
    expect(createHmac('sha256', 'secret').update('v1.payload').digest('hex')).toBe(text);
  });

  it('compares in constant-shape and rejects different lengths', () => {
    const a = ShimBuffer.from('abcd');
    expect(timingSafeEqual(a, ShimBuffer.from('abcd'))).toBe(true);
    expect(timingSafeEqual(a, ShimBuffer.from('abce'))).toBe(false);
    expect(() => timingSafeEqual(a, ShimBuffer.from('abc'))).toThrow();
    expect(nodeSafeEqual(Buffer.from('abcd'), Buffer.from('abcd'))).toBe(true);
  });
});

describe('demo Buffer shim', () => {
  it('round-trips utf8 and base64url like Node', () => {
    for (const s of [
      '',
      'a',
      'ab',
      'abc',
      'abcd',
      'Habari yako, mjini ya Nairobi ✓',
      '{"uid":"01H"}',
    ]) {
      const mine = ShimBuffer.from(s).toString('base64url');
      expect(mine).toBe(Buffer.from(s).toString('base64url'));
      expect(ShimBuffer.from(mine, 'base64url').toString('utf8')).toBe(s);
    }
  });
});
