import { describe, expect, it } from 'vitest';
import { linkHref, parseText } from '../src/screens/RichText';

const known = new Map([['alice', 'gh:1'], ['bob-x', 'gh:2']]);
const nameOf = (l: string) => known.get(l);
const links = (s: string) => parseText(s).filter((p) => p.kind === 'link').map((p) => (p as { href: string }).href);
const shape = (s: string) => parseText(s, nameOf).map((p) => `${p.kind}:${p.text}`);

describe('links', () => {
  it('finds http, https and www. addresses', () => {
    expect(links('see https://github.com/a/b?x=1#y and http://example.org/')).toEqual(['https://github.com/a/b?x=1#y', 'http://example.org/']);
    expect(links('go to www.example.com/path')).toEqual(['https://www.example.com/path']);
  });

  it('keeps punctuation after a link as text', () => {
    expect(shape('Look: https://x.com.')).toEqual(['text:Look: ', 'link:https://x.com', 'text:.']);
    expect(shape('(see https://x.com/a)')).toEqual(['text:(see ', 'link:https://x.com/a', 'text:)']);
    expect(links('https://en.wikipedia.org/wiki/Foo_(bar), ok')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)']);
    expect(links('"https://x.com/q"!?')).toEqual(['https://x.com/q']);
  });

  it('leaves everything else as text', () => {
    for (const s of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'example.com', 'ftp://x.com', 'www.', 'https://', 'http://intranet', 'mail me@www.x.com', 'xhttps://x.com', 'https://user:pw@x.com'])
      expect(links(s), s).toEqual([]);
  });

  it('only accepts http and https', () => {
    expect(linkHref('https://x.com')).toBe('https://x.com');
    expect(linkHref('javascript://x.com/%0aalert(1)')).toBeUndefined();
    expect(linkHref('HTTPS://X.COM')).toBe('HTTPS://X.COM');
  });

  it('keeps the text exactly', () => {
    const s = 'a https://x.com/é?q=1 b www.y.org. c';
    expect(parseText(s, nameOf).map((p) => p.text).join('')).toBe(s);
  });
});

describe('@names', () => {
  it('links people you chat with, ignoring case', () => {
    expect(shape('hi @Alice and @bob-x!')).toEqual(['text:hi ', 'name:@Alice', 'text: and ', 'name:@bob-x', 'text:!']);
    const p = parseText('@alice', nameOf)[0];
    expect(p).toEqual({ kind: 'name', text: '@alice', address: 'gh:1' });
  });

  it('leaves strangers, emails and partial names as text', () => {
    for (const s of ['ask @carol', 'mail alice@x.com', 'x@alice', '@alice-', '@alice_x', '@alice@x.com', 'https://x.com/@alice'])
      expect(parseText(s, nameOf).every((p) => p.kind !== 'name'), s).toBe(true);
  });

  it('a name and a link side by side', () => {
    expect(shape('@alice https://x.com')).toEqual(['name:@alice', 'text: ', 'link:https://x.com']);
  });
});
