/**
 * Locking the app on this browser: a passkey or a PIN opens it, and it locks itself after 10
 * minutes with no use. While locked nothing runs, so nothing syncs. With a PIN (or a passkey
 * without PRF), a reload within that time (a phone reloads a page left in the background) opens as
 * it was: see RESUME_KEY. A passkey that encrypts this browser is asked for again after any reload,
 * since opening without it would mean keeping its key on disk.
 *
 * - A passkey that can make a secret (the WebAuthn PRF extension) also encrypts what this browser
 *   stores: keys, chat state, messages. The data key is kept twice, once sealed with the passkey's
 *   secret and once with a key from the recovery code (via the sync key), so a lost passkey
 *   doesn't lose the data.
 * - A passkey without PRF, or a PIN, is only a screen lock: the data stays as it is, and someone
 *   with the computer could read it. A PIN can be guessed by trying them all.
 */
import { hkdfAesKey } from 'keyhold/util';

export const LOCK_KEY = 'lock';
/**
 * Unlocked, and when it was last used (ResumeRecord): a reload within the lock time opens
 * straight away. Phones reload a page that was in the background (switching apps, low memory), and
 * that must not lock the app before its time.
 */
export const RESUME_KEY = 'lock-resume';
/** Idle time before the app locks itself, unless the person picked another (LockConfig.idleMs). */
export const IDLE_LOCK_MS = 10 * 60_000;
/** The choices in Settings; 0 = never lock by itself. */
export const IDLE_CHOICES: { ms: number; label: string }[] = [
  { ms: 10 * 60_000, label: '10 min' },
  { ms: 15 * 60_000, label: '15 min' },
  { ms: 30 * 60_000, label: '30 min' },
  { ms: 60 * 60_000, label: '1 hour' },
  { ms: 0, label: 'Never' },
];

export interface LockConfig {
  v: 1;
  kind: 'passkey' | 'pin';
  /** Passkey: base64url credential id. */
  credentialId?: string;
  /** Data is encrypted (a passkey with PRF): the data key sealed with the passkey's secret... */
  wrapPasskey?: Uint8Array;
  /** ...and with a key from the sync key, for unlocking with the recovery code. */
  wrapCode?: Uint8Array;
  /** Idle time before it locks itself: 0 never, unset the default (IDLE_LOCK_MS). */
  idleMs?: number;
  /** PIN: PBKDF2 salt and hash. */
  pinSalt?: Uint8Array;
  pinHash?: Uint8Array;
  /** A change was under way when the tab closed: data is being moved to the new key... */
  rewriting?: boolean;
  /** ...or off the old one (the lock comes off, or is replaced). */
  removing?: boolean;
}

/**
 * Kept while the app is unlocked with a lock that doesn't encrypt (PIN, or a passkey without PRF):
 * only the time of last use, never a key. Gone on locking, and at the first start after the lock
 * time. (Until 2026-12-12 it also held the data key of an encrypting passkey lock, so that lock
 * survived a reload too; a record like that is deleted unused, see Session.resume.)
 */
export interface ResumeRecord {
  v: 1;
  /** Last use (a click, key, scroll or touch), ms. */
  last: number;
  /** Only in old records: never read, deleted on sight. */
  key?: CryptoKey;
}

/** A reload at `now` still opens unlocked: used within the lock time (0 = never locks by itself). */
export const resumable = (r: { last: number } | undefined, idleMs: number, now = Date.now()) =>
  !!r && r.last <= now + 60_000 && (idleMs === 0 || now - r.last < idleMs);

/** The two WebAuthn calls the lock needs; tests pass a fake. */
export interface PasskeyApi {
  available(): boolean;
  /** Make a passkey for this account and, if it can, its PRF secret for `salt`. */
  create(input: { rpId: string; userId: Uint8Array; name: string; salt: Uint8Array }): Promise<{ credentialId: string; secret?: Uint8Array }>;
  /** Ask for a passkey (one of `credentialIds`, or any of this site's when empty), with its PRF secret if it has one. */
  get(input: { rpId: string; credentialIds: string[]; salt: Uint8Array }): Promise<{ credentialId: string; secret?: Uint8Array }>;
}

/**
 * The PRF salt: one per account, the same on every browser, so the same passkey gives the same
 * secret anywhere. Each use derives its own key from the secret (see `passkeyKey`).
 */
export async function passkeySalt(account: number | string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`chat-web/v1/passkey-salt:${account}`)));
}

/** The key that seals this browser's data key, from the passkey's PRF secret. */
export function passkeyKey(secret: Uint8Array): Promise<CryptoKey> {
  return hkdfAesKey(secret, 'chat-web/v1/local-data/passkey', ['encrypt', 'decrypt']);
}

/** The key that seals this browser's data key, from the sync key (which the recovery code gives). */
export function codeKey(syncKey: Uint8Array): Promise<CryptoKey> {
  return hkdfAesKey(syncKey, 'chat-web/v1/local-data/code', ['encrypt', 'decrypt']);
}

export async function newDataKey(): Promise<{ raw: Uint8Array; key: CryptoKey }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return { raw, key: await importDataKey(raw) };
}

export function importDataKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const LOCK_AD = new TextEncoder().encode('chat-web/v1/local-data-key');

export async function wrapDataKey(wrapping: CryptoKey, raw: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: LOCK_AD }, wrapping, raw as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

/** The data key, or undefined if `wrapping` is the wrong key. */
export async function unwrapDataKey(wrapping: CryptoKey, sealed: Uint8Array): Promise<CryptoKey | undefined> {
  try {
    const raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: LOCK_AD }, wrapping, sealed.slice(12)));
    const key = await importDataKey(raw);
    raw.fill(0);
    return key;
  } catch {
    return undefined;
  }
}

const PIN_ROUNDS = 300_000;

export async function hashPin(pin: string, salt: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: PIN_ROUNDS }, base, 256));
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** A PIN is 4 to 12 digits. */
export const validPin = (pin: string) => /^\d{4,12}$/.test(pin);

// ---- the real WebAuthn calls ----

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const bytes = (src: BufferSource) => (src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength)).slice();

type PrfOut = { enabled?: boolean; results?: { first?: BufferSource } };
const prfOf = (c: PublicKeyCredential) => (c.getClientExtensionResults() as { prf?: PrfOut }).prf;

/** WebAuthn errors as something to show: a cancel says so plainly. */
function passkeyError(e: unknown): Error {
  const name = (e as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return new Error('The passkey request was cancelled or timed out.');
  if (name === 'InvalidStateError') return new Error('This device already has a passkey for this account.');
  if (name === 'SecurityError') return new Error('Passkeys don’t work on this address.');
  return e instanceof Error ? e : new Error(String(e));
}

export const webauthn: PasskeyApi = {
  available: () => typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials,

  async create({ rpId, userId, name, salt }) {
    let cred: PublicKeyCredential | null;
    try {
      cred = (await navigator.credentials.create({
        publicKey: {
          rp: { id: rpId, name: 'Chat over GitHub' },
          user: { id: userId as BufferSource, name, displayName: name },
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
    } catch (e) {
      throw passkeyError(e);
    }
    if (!cred) throw new Error('The passkey request was cancelled or timed out.');
    const credentialId = b64url(new Uint8Array(cred.rawId));
    const first = prfOf(cred)?.results?.first;
    return { credentialId, secret: first ? bytes(first) : undefined };
  },

  async get({ rpId, credentialIds, salt }) {
    let cred: PublicKeyCredential | null;
    try {
      cred = (await navigator.credentials.get({
        publicKey: {
          rpId,
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          userVerification: 'required',
          allowCredentials: credentialIds.map((id) => ({ type: 'public-key' as const, id: unb64url(id) as BufferSource })),
          extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
    } catch (e) {
      throw passkeyError(e);
    }
    if (!cred) throw new Error('The passkey request was cancelled or timed out.');
    const first = prfOf(cred)?.results?.first;
    return { credentialId: b64url(new Uint8Array(cred.rawId)), secret: first ? bytes(first) : undefined };
  },
};
