import { describe, expect, it } from 'vitest';
import { segments } from '../../packages/client/src/ui/text.ts';
import type { Segment } from '../../packages/client/src/ui/text.ts';

const links = (s: Segment[]) => s.filter((x) => x.type === 'link');
const joined = (s: Segment[]) => s.map((x) => x.text).join('');

describe('safe text rendering', () => {
  it('leaves plain text alone', () => {
    expect(segments('hello there')).toEqual([{ type: 'text', text: 'hello there' }]);
  });

  it('links http and https URLs and keeps the surrounding text', () => {
    const s = segments('see https://example.org/a?b=1#c now');
    expect(s).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'link', text: 'https://example.org/a?b=1#c', href: 'https://example.org/a?b=1#c' },
      { type: 'text', text: ' now' },
    ]);
  });

  it('adds https to bare www. links', () => {
    expect(links(segments('go to www.example.org today'))[0]).toMatchObject({
      text: 'www.example.org',
      href: 'https://www.example.org/',
    });
  });

  it('does not swallow trailing punctuation or an unbalanced closing parenthesis', () => {
    expect(links(segments('(see https://example.org/x).'))[0]?.text).toBe('https://example.org/x');
    expect(links(segments('Really? https://example.org/y!'))[0]?.text).toBe(
      'https://example.org/y',
    );
    expect(links(segments('https://en.example.org/wiki/Thing_(band)'))[0]?.text).toBe(
      'https://en.example.org/wiki/Thing_(band)',
    );
  });

  it('never links dangerous or non-web schemes', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.org/file',
      'file:///etc/passwd',
      'vbscript:msgbox',
    ]) {
      expect(links(segments(bad))).toHaveLength(0);
    }
  });

  it('does not link a URL whose visible host differs from where it goes (userinfo trick)', () => {
    expect(links(segments('https://mybank.com@evil.example/login'))).toHaveLength(0);
  });

  it('shows the real host of a look-alike (punycode) domain', () => {
    const l = links(segments('https://аpple.com/login'))[0];
    expect(l?.href).toContain('xn--');
    expect(l?.text).toContain('xn--');
  });

  it('keeps HTML as text so the view layer escapes it', () => {
    const s = segments('<img src=x onerror=alert(1)> <b>hi</b> https://example.org');
    expect(joined(s)).toBe('<img src=x onerror=alert(1)> <b>hi</b> https://example.org');
    expect(links(s)).toHaveLength(1);
  });

  it('refuses absurdly long URLs and single-label hosts', () => {
    expect(links(segments(`https://example.org/${'a'.repeat(3000)}`))).toHaveLength(0);
    expect(links(segments('http://intranet/secret'))).toHaveLength(0);
    expect(links(segments('http://localhost:3000/x'))).toHaveLength(1);
  });

  it('round-trips: segments always rebuild the original text', () => {
    const body = 'a https://example.org/1, b www.example.com/2. c (https://example.org/3) d';
    expect(joined(segments(body))).toBe(body);
  });
});
