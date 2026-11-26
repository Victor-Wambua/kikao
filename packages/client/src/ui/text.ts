/**
 * Link-safe text rendering.
 *
 * Message bodies are never inserted as HTML. They are split into text and link segments and
 * rendered as text nodes and anchors by the view layer, so there is nothing to escape wrongly.
 * Only http(s) URLs become links; credentials in the URL, absurd lengths and look-alike
 * (punycode) hosts are handled explicitly.
 */
export type Segment = { type: 'text'; text: string } | { type: 'link'; text: string; href: string };

const CANDIDATE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?'"\]}]+$/;
const MAX_URL = 2048;

function stripTrailing(raw: string): string {
  let url = raw;
  for (;;) {
    const m = TRAILING.exec(url);
    if (m) {
      url = url.slice(0, m.index);
      continue;
    }
    // A closing parenthesis belongs to the URL only if it balances an opening one inside it.
    if (url.endsWith(')') && count(url, ')') > count(url, '(')) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

const count = (s: string, ch: string): number => s.split(ch).length - 1;

function safeUrl(candidate: string): URL | null {
  if (candidate.length > MAX_URL) return null;
  const withScheme = /^www\./i.test(candidate) ? `https://${candidate}` : candidate;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  // `https://bank.com@evil.test` shows one host and goes to another: never link it.
  if (u.username !== '' || u.password !== '') return null;
  if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
  return u;
}

export function segments(body: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of body.matchAll(CANDIDATE)) {
    const start = m.index ?? 0;
    const candidate = stripTrailing(m[0]);
    const u = safeUrl(candidate);
    if (!u) continue;
    if (start > last) out.push({ type: 'text', text: body.slice(last, start) });
    // Show the real host when it is written in look-alike characters.
    const shown = u.hostname.split('.').some((l) => l.startsWith('xn--')) ? u.href : candidate;
    out.push({ type: 'link', text: shown, href: u.href });
    last = start + candidate.length;
  }
  if (last < body.length) out.push({ type: 'text', text: body.slice(last) });
  return out.length > 0 ? out : [{ type: 'text', text: body }];
}
