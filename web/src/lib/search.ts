/**
 * Message search, on this browser only: the messages it already decrypted and stored. Nothing
 * here talks to GitHub or the Worker.
 *
 * Matching is "contains", not word-based, so it works for languages written without spaces
 * (Chinese, Japanese). Case and character width (full-width Ａ, half-width ｶ) are ignored.
 */
import type { MsgRecord } from './session';

/** A match in the original text: [start, end) in UTF-16 offsets. */
export type Range = [number, number];

/** `s` folded for matching, and for each folded code unit the offset in `s` it came from. */
export function fold(s: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  let at = 0;
  for (const ch of s) {
    const f = ch.normalize('NFKC').toLowerCase();
    text += f;
    for (let i = 0; i < f.length; i++) map.push(at);
    at += ch.length;
  }
  map.push(s.length);
  return { text, map };
}

/** The query as it is matched: folded, trimmed, inner spaces kept as typed (one space each). */
export function foldQuery(q: string): string {
  return fold(q.trim().replace(/\s+/g, ' ')).text;
}

/** Every place `query` (already folded) occurs in `text`, without overlaps. */
export function findAll(text: string, query: string): Range[] {
  if (!query) return [];
  const { text: f, map } = fold(text.replace(/\s/g, ' '));
  const out: Range[] = [];
  for (let i = f.indexOf(query); i >= 0; i = f.indexOf(query, i + query.length)) {
    const start = map[i]!;
    // The end is the start of the code point after the match's last unit.
    let end = map[i + query.length]!;
    if (end <= start) end = start + 1;
    out.push([start, end]);
  }
  return out;
}

/** The text of a message that search looks at, or undefined for one it skips. */
export function searchableText(m: MsgRecord): string | undefined {
  if (m.deleted || m.kind === 'system') return undefined;
  if (m.kind === 'attachment') {
    const name = m.file && !m.file.mime?.startsWith('image/') ? m.file.name : undefined;
    return [m.caption, name].filter(Boolean).join(' · ') || undefined;
  }
  return m.body || undefined;
}

/** A piece of text to show, with the matches marked. */
export type Piece = { text: string; hit?: boolean };

/**
 * A one-line excerpt around the first match: up to `before` characters ahead of it (cut at a
 * space when there is one nearby), then the rest of the line as space allows (CSS cuts the end).
 */
export function snippet(text: string, ranges: Range[], before = 24): Piece[] {
  const flat = text.replace(/\s+/g, (w) => ' '.padEnd(w.length));
  const first = ranges[0]?.[0] ?? 0;
  let from = Math.max(0, first - before);
  if (from > 0) {
    const sp = flat.indexOf(' ', from);
    if (sp >= 0 && sp < first) from = sp + 1;
  }
  const out: Piece[] = [];
  if (from > 0) out.push({ text: '…' });
  let at = from;
  for (const [s, e] of ranges) {
    if (e <= at) continue;
    if (s > at) out.push({ text: flat.slice(at, s) });
    out.push({ text: flat.slice(Math.max(s, at), e), hit: true });
    at = e;
  }
  if (at < flat.length) out.push({ text: flat.slice(at) });
  // Runs of spaces from line breaks read as one.
  return out.map((p) => ({ ...p, text: p.text.replace(/ {2,}/g, ' ') }));
}

/** `text` split into marked and unmarked pieces (for names and titles). */
export function marked(text: string, query: string): Piece[] {
  const ranges = findAll(text, query);
  if (!ranges.length) return [{ text }];
  const out: Piece[] = [];
  let at = 0;
  for (const [s, e] of ranges) {
    if (s > at) out.push({ text: text.slice(at, s) });
    out.push({ text: text.slice(s, e), hit: true });
    at = e;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
