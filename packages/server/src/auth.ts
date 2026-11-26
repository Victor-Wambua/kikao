import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Deliberately minimal session tokens: `v1.<payload>.<hmac>` where payload is base64url JSON.
 * HMAC-SHA256 over the payload with a server secret. No refresh, no revocation list.
 * See docs/CASE-STUDY.md for what a production system would add.
 */
export interface TokenClaims {
  uid: string;
  name: string;
  /** issued-at, seconds */
  iat: number;
  /** expiry, seconds */
  exp: number;
}

const b64 = (buf: Buffer | string): string => Buffer.from(buf).toString('base64url');

export const TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export function signToken(
  secret: string,
  user: { id: string; name: string },
  nowMs: number = Date.now(),
  ttlSeconds = TOKEN_TTL_SECONDS,
): string {
  const iat = Math.floor(nowMs / 1000);
  const claims: TokenClaims = { uid: user.id, name: user.name, iat, exp: iat + ttlSeconds };
  const payload = b64(JSON.stringify(claims));
  return `v1.${payload}.${mac(secret, payload)}`;
}

function mac(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(`v1.${payload}`).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    // Still do a comparison so timing does not depend on where the lengths differ.
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function verifyToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): TokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payload, sig] = parts as [string, string, string];
  if (!safeEqual(mac(secret, payload), sig)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenClaims;
    if (
      typeof claims.uid !== 'string' ||
      typeof claims.exp !== 'number' ||
      claims.exp * 1000 <= nowMs
    ) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}
