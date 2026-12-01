/**
 * The app's languages. Text is written in English in the code, wrapped in `t()`; other
 * languages are dictionaries keyed by that English text (`zh.ts`). Anything a dictionary
 * doesn't have yet shows in English, so new screens work before they are translated.
 *
 *   t('Start a chat')                         plain text
 *   t('Waiting for {names} to accept', { names })   with values; `{name}` marks each one
 *   tx('Signed in as {login}', { login: <strong>…</strong> })   values that are elements
 *   tr(message)                               text made elsewhere (errors, sync notices):
 *                                             matched against the keys, `{x}` matching anything
 */
import { Fragment, createElement, useSyncExternalStore, type ReactNode } from 'react';
import { ZH } from './zh';

export type Lang = 'en' | 'zh';
export type LangChoice = 'auto' | Lang;
export const LANGS: { id: LangChoice; name: string }[] = [
  { id: 'auto', name: 'Browser language' },
  { id: 'en', name: 'English' },
  { id: 'zh', name: '简体中文' },
];

const KEY = 'kh.lang';
const DICTS: Record<Lang, Record<string, string>> = { en: {}, zh: ZH };

function read(): LangChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'en' || v === 'zh' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

/** The browser's own languages, in order: Chinese if it comes before English. */
export function browserLang(langs: readonly string[] = typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language]): Lang {
  for (const l of langs) {
    const x = l.toLowerCase();
    if (x.startsWith('zh')) return 'zh';
    if (x.startsWith('en')) return 'en';
  }
  return 'en';
}

let choice: LangChoice = read();
let current: Lang = choice === 'auto' ? browserLang() : choice;
let version = 0;
const listeners = new Set<() => void>();

function apply() {
  current = choice === 'auto' ? browserLang() : choice;
  if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
  version++;
  listeners.forEach((l) => l());
}

export const lang = () => current;
export const langChoice = () => choice;
export function setLang(c: LangChoice) {
  choice = c;
  try {
    if (c === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, c);
  } catch { /* private window: this tab only */ }
  apply();
}
export function initLang() {
  apply();
  // Another tab changed it, or the browser's own language changed.
  addEventListener('storage', (e) => { if (e.key === KEY) { choice = read(); apply(); } });
  addEventListener('languagechange', () => { if (choice === 'auto') apply(); });
}
export function onLang(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
/** Re-render on a language change. The root calls this, so every screen follows. */
export function useLang(): Lang {
  useSyncExternalStore(onLang, () => version);
  return current;
}

type Vars = Record<string, string | number>;
/** No space between two Chinese characters: "{who} 已加入" with who = "你" reads "你已加入". */
const tidy = (s: string) => (current === 'zh' ? s.replace(/([\u4e00-\u9fff]) (?=[\u4e00-\u9fff])/g, '$1') : s);
const fill = (s: string, vars?: Vars) => (vars ? tidy(s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))) : s);

/** English `en` in the current language, with `{name}` values filled in. */
export function t(en: string, vars?: Vars): string {
  return fill(DICTS[current][en] ?? en, vars);
}

/** Like `t`, but the values can be elements (a link, bold text). */
export function tx(en: string, vars: Record<string, ReactNode>): ReactNode {
  const s = DICTS[current][en] ?? en;
  const parts = s.split(/\{(\w+)\}/g);
  return createElement(Fragment, null, ...parts.map((p, i) => (i % 2 ? createElement(Fragment, { key: i }, p in vars ? vars[p] : `{${p}}`) : p)));
}

/** Patterns for `tr`, made once per language from the keys that have `{values}`. */
const patterns = new Map<Lang, { re: RegExp; names: string[]; key: string; to: string }[]>();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function patternsFor(l: Lang) {
  let p = patterns.get(l);
  if (!p) {
    p = Object.entries(DICTS[l])
      .filter(([k]) => /\{\w+\}/.test(k))
      .map(([k, to]) => {
        const names: string[] = [];
        const re = new RegExp('^' + k.split(/(\{\w+\})/g).map((x) => {
          const m = /^\{(\w+)\}$/.exec(x);
          if (!m) return esc(x);
          names.push(m[1]!);
          return '(.+?)';
        }).join('') + '$', 's');
        return { re, names, key: k, to };
      });
    patterns.set(l, p);
  }
  return p;
}

/**
 * Translate text that was made in English somewhere else (an error message, a sync notice).
 * Exact keys first, then keys with `{values}`. Anything unknown stays as it is.
 */
export function tr(s: string): string;
export function tr(s: string | undefined): string | undefined;
export function tr(s: string | undefined): string | undefined {
  if (!s || current === 'en') return s;
  const d = DICTS[current];
  if (d[s]) return d[s];
  for (const { re, names, key, to } of patternsFor(current)) {
    const m = re.exec(s);
    // A value in quotes (a group's name) is someone's own text: it stays as it is.
    if (m) return fill(to, Object.fromEntries(names.map((n, i) => [n, key.includes(`“{${n}}”`) ? m[i + 1]! : tr(m[i + 1]!)])));
  }
  return s;
}

/** For tests: which keys a language lacks, out of `keys`. */
export const missing = (l: Lang, keys: string[]) => keys.filter((k) => !(k in DICTS[l]));

/** The locale for dates and times: Chinese in Chinese, else the browser's own (en-GB keeps its order). */
export const dateLocale = (): string[] => (current === 'zh' ? ['zh-CN'] : browserLang() === 'en' ? [] : ['en']);

/**
 * A chat list line or quote made by `previewText`: someone's own message stays as it is, only
 * the app's own words ("Message deleted", "📷 Photo") change language.
 */
export function tPreview(s: string): string;
export function tPreview(s: string | undefined): string | undefined;
export function tPreview(s: string | undefined): string | undefined {
  if (s === 'Message deleted') return t(s);
  if (s === '📷 Photo') return `📷 ${t('Photo')}`;
  if (s === '📎 file') return `📎 ${t('file')}`;
  return s;
}
