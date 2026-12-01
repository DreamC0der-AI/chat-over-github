import { createContext, Fragment, useContext } from 'react';

/** One piece of a message: plain text, a web link, or an @name of someone you chat with. */
export type Piece = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string } | { kind: 'name'; text: string; address: string };

// A link starts with http://, https:// or www. and isn't glued to a word, an email or a path before it.
const LINK = /(?<![\w@./:-])(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
// A GitHub login: letters, digits and single hyphens inside, up to 39 characters.
const NAME = /(?<![\w@./-])@([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38})(?![\w-]|@)/gi;
const TRAIL = /[.,;:!?'"’”…*_~]$/;
const PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** Punctuation after an address stays text: "see https://x.com." and "(https://x.com)". */
function trimLink(s: string) {
  for (;;) {
    const last = s.at(-1) ?? '';
    if (TRAIL.test(last)) s = s.slice(0, -1);
    else if (PAIRS[last] && count(s, last) > count(s, PAIRS[last]!)) s = s.slice(0, -1);
    else return s;
  }
}
const count = (s: string, c: string) => s.split(c).length - 1;

/** Only http and https with a real host; anything else stays text. */
export function linkHref(raw: string): string | undefined {
  const href = /^www\./i.test(raw) ? `https://${raw}` : raw;
  try {
    const u = new URL(href);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || u.password) return undefined;
    // "www." alone, or "http://x" with no dot, isn't a site anyone means.
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return undefined;
    return href;
  } catch {
    return undefined;
  }
}

/**
 * Splits message text into pieces. `nameOf` maps a lower-case login to the person's address for
 * people you chat with; other @names stay text.
 */
export function parseText(text: string, nameOf: (login: string) => string | undefined = () => undefined): Piece[] {
  const out: Piece[] = [];
  const push = (p: Piece) => {
    const prev = out.at(-1);
    if (p.kind === 'text' && prev?.kind === 'text') prev.text += p.text;
    else if (p.text) out.push(p);
  };
  const names = (s: string) => {
    let at = 0;
    for (const m of s.matchAll(NAME)) {
      const address = nameOf(m[1]!.toLowerCase());
      if (!address) continue;
      push({ kind: 'text', text: s.slice(at, m.index) });
      push({ kind: 'name', text: m[0], address });
      at = m.index! + m[0].length;
    }
    push({ kind: 'text', text: s.slice(at) });
  };
  let at = 0;
  for (const m of text.matchAll(LINK)) {
    const raw = trimLink(m[0]);
    const href = linkHref(raw);
    if (!href) continue;
    names(text.slice(at, m.index));
    push({ kind: 'link', text: raw, href });
    at = m.index! + raw.length;
  }
  names(text.slice(at));
  return out;
}

/** What a message needs to draw @names: who you chat with, and how to open their card. */
export const PeopleContext = createContext<{ nameOf: (login: string) => string | undefined; open: (address: string) => void }>({ nameOf: () => undefined, open: () => undefined });

/** Message text with clickable links (new tab, no referrer) and @names (contact card). */
export function RichText({ text }: { text: string }) {
  const people = useContext(PeopleContext);
  return (
    <>
      {parseText(text, people.nameOf).map((p, i) => (
        <Fragment key={i}>
          {p.kind === 'text' ? p.text : p.kind === 'link' ? (
            <a href={p.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" title={p.href}>{p.text}</a>
          ) : (
            <button type="button" className="mention" onClick={() => people.open(p.address)}>{p.text}</button>
          )}
        </Fragment>
      ))}
    </>
  );
}
