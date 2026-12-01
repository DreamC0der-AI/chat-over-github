import { go } from '../ui';

/** What a chat should do when it opens: show one message, and/or open its search with a query. */
export interface ChatNav { key: string; id?: string; q?: string; n: number }

let pending: ChatNav | undefined;
let n = 0;
const listeners = new Set<() => void>();

/** Open a chat at a message (`id`) or with its search open (`q`, '' for an empty box). */
export function openInChat(key: string, opts: { id?: string; q?: string }) {
  pending = { key, ...opts, n: ++n };
  go(`/c/${encodeURIComponent(key)}`);
  for (const f of listeners) f();
}

/** The request for chat `key`, if there is one; it is handed out once. */
export function takeNav(key: string): ChatNav | undefined {
  if (pending?.key !== key) return undefined;
  const p = pending;
  pending = undefined;
  return p;
}

export function onNav(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}
