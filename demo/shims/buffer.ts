/**
 * Just enough of Node's Buffer for packages/server/src/auth.ts: `Buffer.from(string | bytes, enc)`
 * and `toString('utf8' | 'base64url')`. Only the demo bundle uses this; the server uses the real one.
 */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function encodeB64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63);
    if (i + 1 < bytes.length) out += B64.charAt((n >> 6) & 63);
    if (i + 2 < bytes.length) out += B64.charAt(n & 63);
  }
  return out;
}

function decodeB64Url(text: string): Uint8Array {
  const clean = text.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
    }
  }
  return Uint8Array.from(out);
}

class BufferShim extends Uint8Array {
  override toString(encoding?: string): string {
    if (encoding === 'base64url') return encodeB64Url(this);
    if (encoding === 'hex') return [...this].map((x) => x.toString(16).padStart(2, '0')).join('');
    return new TextDecoder().decode(this);
  }
}

export const Buffer = {
  from(input: string | ArrayLike<number>, encoding?: string): BufferShim {
    const bytes =
      typeof input === 'string'
        ? encoding === 'base64url' || encoding === 'base64'
          ? decodeB64Url(input)
          : new TextEncoder().encode(input)
        : Uint8Array.from(input);
    const b = new BufferShim(bytes.length);
    b.set(bytes);
    return b;
  },
};
