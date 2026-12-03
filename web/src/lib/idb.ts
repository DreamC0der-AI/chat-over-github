/**
 * IndexedDB for this browser: device keystore (box 1), ephemeral keys (box 2), decrypted
 * message cache, the pictures and files sent or opened here, and small app records. One
 * database per GitHub account.
 */
import type { DeviceKeystore, DeviceStorage, EphemeralKeyStore } from 'keyhold/storage';

/** `files`: an attachment's decrypted bytes (a Uint8Array) by its blob ref. */
const STORES = ['keystore', 'ephemeral', 'kv', 'messages', 'files'] as const;
type StoreName = (typeof STORES)[number];

/** How long an open or delete may wait for this app's other tabs to let go of the database. */
const BLOCKED_MS = 5000;
export const BLOCKED_MESSAGE = 'Chat over GitHub is open in another tab. Close it, then try again.';

export interface DbOptions {
  /** Records that stay readable while the app is locked (see `setKey`): store and key. */
  plain?: (store: StoreName, key: IDBValidKey) => boolean;
  /** Counts and fences this tab's transactions (see WorkGate). */
  gate?: { track<T>(fn: () => Promise<T>): Promise<T> };
  /** Another tab is upgrading or deleting the database: this connection has been closed, reload. */
  onVersionChange?: () => void;
}

/** Thrown on reading an encrypted record without the key: the app is locked. */
export class LockedError extends Error {
  constructor() {
    super('Chat over GitHub is locked.');
  }
}

/** An encrypted record. In the messages store it keeps the fields the store is sorted by. */
interface Sealed { $e: Uint8Array; groupId?: unknown; id?: unknown; ts?: unknown }
const isSealed = (v: unknown): v is Sealed => !!v && typeof v === 'object' && (v as Sealed).$e instanceof Uint8Array;

export class Db {
  private closed = false;
  /** Encrypts what this browser stores (the lock with a passkey). Unset: records are written as they are. */
  private key?: CryptoKey;
  /** The key records had before `rewriteAll`, still read while it runs. */
  private oldKey?: CryptoKey;
  /** Counts this tab's writes to each chat room's messages, so a cache of them (search) knows when to read again. */
  private stamps = new Map<string, number>();
  /** Bumped by every message write; a room's stamp alone misses keys whose room isn't known. */
  private allStamp = 0;
  private constructor(readonly db: IDBDatabase, readonly name: string, private readonly opts: DbOptions = {}) {
    // Without this, another tab's upgrade (or "Forget this browser") waits on us forever.
    db.onversionchange = () => {
      this.close();
      opts.onVersionChange?.();
    };
  }

  /** `factory` is the browser's indexedDB; tests pass their own, one per simulated browser. */
  static async open(name: string, factory: IDBFactory = indexedDB, opts: DbOptions = {}): Promise<Db> {
    // Open whatever version is there; if a store is missing (a store added in a later build),
    // reopen one version up so the upgrade adds it.
    let db = await openRaw(name, factory);
    if (STORES.some((s) => !db.objectStoreNames.contains(s))) {
      const v = db.version + 1;
      db.close();
      db = await openRaw(name, factory, v);
    }
    return new Db(db, name, opts);
  }

  /** Delete the database; resolves only once it is gone. Rejects if another tab keeps it open. */
  static delete(name: string, factory: IDBFactory = indexedDB): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = factory.deleteDatabase(name);
      let t: ReturnType<typeof setTimeout> | undefined;
      req.onsuccess = () => {
        clearTimeout(t);
        resolve();
      };
      req.onerror = () => {
        clearTimeout(t);
        reject(req.error);
      };
      // Other connections were asked to close (versionchange). Up-to-date tabs do at once; give
      // an old one a moment, then say what to do. The delete still happens once it closes.
      req.onblocked = () => {
        t ??= setTimeout(() => reject(new Error(BLOCKED_MESSAGE)), BLOCKED_MS);
      };
    });
  }

  close() {
    this.closed = true;
    this.db.close();
  }

  private run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
    const go = () => this.runNow(store, mode, fn);
    return this.opts.gate ? this.opts.gate.track(go) : go();
  }

  private runNow<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The local database is closed. Reload the page.'));
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const s = tx.objectStore(store);
      const req = fn(s);
      let result: T;
      if (req) req.onsuccess = () => (result = req.result);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /** Encrypt records from now on with `key` (and read encrypted ones); undefined writes them as they are. */
  setKey(key: CryptoKey | undefined) {
    this.key = key;
  }
  get encrypting() {
    return !!this.key;
  }
  get currentKey() {
    return this.key;
  }

  private async seal(store: StoreName, value: unknown, key?: IDBValidKey): Promise<unknown> {
    if (!this.key) return value;
    const k = key ?? messageKey(value);
    if (this.opts.plain?.(store, k)) return value;
    // Files are bytes, often megabytes: sealed as they are, not as JSON.
    const $e = store === 'files' ? await sealBytes(this.key, aad(store, k), value as Uint8Array) : await sealValue(this.key, aad(store, k), value);
    if (store !== 'messages') return { $e } satisfies Sealed;
    const m = value as Sealed;
    return { $e, groupId: m.groupId, id: m.id, ts: m.ts } satisfies Sealed;
  }

  private async unseal<T>(store: StoreName, value: unknown, key?: IDBValidKey): Promise<T> {
    if (!isSealed(value)) return value as T;
    const ad = aad(store, key ?? ([value.groupId, value.id] as IDBValidKey));
    // While `rewriteAll` moves records to a new key (or off it), some still have the old one.
    for (const k of [this.key, this.oldKey]) {
      if (!k) continue;
      const v = store === 'files' ? await openBytes(k, ad, value.$e) : await openValue(k, ad, value.$e);
      if (v !== NOT_OPENED) return v as T;
    }
    if (!this.key && !this.oldKey) throw new LockedError();
    throw new Error('A record in this browser could not be decrypted.');
  }

  async get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    const v = await this.run(store, 'readonly', (s) => s.get(key));
    return v === undefined ? undefined : this.unseal<T>(store, v, key);
  }
  async put(store: StoreName, value: unknown, key?: IDBValidKey): Promise<void> {
    const v = await this.seal(store, value, key);
    await this.run(store, 'readwrite', (s) => { s.put(v, key); });
    if (store === 'messages') this.touch((value as { groupId?: unknown }).groupId);
  }

  /** Changes whenever this tab writes the stored messages of `groupId`. */
  messageStamp(groupId: string): string {
    return `${this.stamps.get(groupId) ?? 0}/${this.allStamp}`;
  }
  private touch(groupId?: unknown) {
    if (typeof groupId === 'string') this.stamps.set(groupId, (this.stamps.get(groupId) ?? 0) + 1);
    else this.allStamp++;
  }

  /**
   * Move every record to `target` (encrypted with it, or as they are when undefined), for turning
   * the passkey lock on or off. New writes use `target` at once; reads open either key until the
   * end. A record the app rewrote meanwhile is left alone (it already has the new form), so this
   * never puts back an older value. Running it again after an interruption finishes the job.
   */
  async rewriteAll(target: CryptoKey | undefined): Promise<void> {
    this.oldKey = this.key;
    this.key = target;
    try {
      for (const store of STORES) {
        const keys = await this.run<IDBValidKey[]>(store, 'readonly', (s) => s.getAllKeys());
        for (let i = 0; i < keys.length; i += 100) {
          const out: { k: IDBValidKey; was: string; v: unknown }[] = [];
          for (const k of keys.slice(i, i + 100)) {
            const raw = await this.run<unknown>(store, 'readonly', (s) => s.get(k));
            if (raw === undefined) continue;
            const want = !!target && !this.opts.plain?.(store, k);
            if (!want && !isSealed(raw)) continue;
            // Sealed already: only if not with the target key.
            if (want && isSealed(raw) && (await (store === 'files' ? openBytes : openValue)(target!, aad(store, k), raw.$e)) !== NOT_OPENED) continue;
            const value = await this.unseal(store, raw, k);
            out.push({ k, was: snapshot(raw), v: await this.seal(store, value, store === 'messages' ? undefined : k) });
          }
          if (!out.length) continue;
          await this.run(store, 'readwrite', (s) => {
            for (const x of out) {
              const req = s.get(x.k);
              req.onsuccess = () => {
                if (req.result === undefined || snapshot(req.result) !== x.was) return;
                if (store === 'messages') s.put(x.v);
                else s.put(x.v, x.k);
              };
            }
          });
        }
      }
    } finally {
      this.oldKey = undefined;
    }
  }

  del(store: StoreName, key: IDBValidKey): Promise<void> {
    return this.run(store, 'readwrite', (s) => { s.delete(key); }).then(() => {
      if (store === 'messages') this.touch(Array.isArray(key) ? key[0] : undefined);
    });
  }
  /** Delete several keys in one transaction. */
  delMany(store: StoreName, keys: IDBValidKey[]): Promise<void> {
    return this.run(store, 'readwrite', (s) => { for (const k of keys) s.delete(k); }).then(() => {
      if (store === 'messages') for (const k of keys) this.touch(Array.isArray(k) ? k[0] : undefined);
    });
  }
  async keys(store: StoreName, prefix = ''): Promise<string[]> {
    const all = await this.run<IDBValidKey[]>(store, 'readonly', (s) => s.getAllKeys());
    return (all as string[]).filter((k) => typeof k === 'string' && k.startsWith(prefix));
  }
  /** Delete the stored messages of one chat room, all of them or those up to a time. */
  async deleteMessages(groupId: string, upTo = Infinity): Promise<void> {
    await this.run('messages', 'readwrite', (s) => {
      const req = s.index('byGroup').openKeyCursor(IDBKeyRange.bound([groupId, -Infinity], [groupId, upTo]));
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        s.delete(c.primaryKey);
        c.continue();
      };
    });
    this.touch(groupId);
  }
  /** The newest stored message of one chat room that passes `keep`, walking back from the end. */
  async lastMessage<T>(groupId: string, keep: (m: T) => boolean): Promise<T | undefined> {
    if (this.key) {
      // Encrypted: `keep` can't run inside the cursor (decrypting is async, and the transaction
      // would end), so read the room's records and open them from the newest back.
      const all = await this.run<unknown[]>('messages', 'readonly', (s) =>
        s.index('byGroup').getAll(IDBKeyRange.bound([groupId, -Infinity], [groupId, Infinity])),
      );
      for (let i = all.length - 1; i >= 0; i--) {
        const m = await this.unseal<T>('messages', all[i]);
        if (keep(m)) return m;
      }
      return undefined;
    }
    let found: T | undefined;
    return this.run('messages', 'readonly', (s) => {
      const req = s.index('byGroup').openCursor(IDBKeyRange.bound([groupId, -Infinity], [groupId, Infinity]), 'prev');
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        // A sealed record without the key (locked): nothing can be read, so nothing is found.
        if (isSealed(c.value)) return;
        if (keep(c.value as T)) found = c.value as T;
        else c.continue();
      };
    }).then(() => found);
  }
  async messages<T>(groupId: string): Promise<T[]> {
    const all = await this.run<unknown[]>('messages', 'readonly', (s) =>
      s.index('byGroup').getAll(IDBKeyRange.bound([groupId, -Infinity], [groupId, Infinity])),
    );
    if (!all.some(isSealed)) return all as T[];
    return Promise.all(all.map((m) => this.unseal<T>('messages', m)));
  }
}

const messageKey = (value: unknown): IDBValidKey => {
  const m = value as { groupId: IDBValidKey; id: IDBValidKey };
  return [m.groupId, m.id];
};
/** Ties a sealed record to its place: a record copied under another key doesn't open. */
const aad = (store: StoreName, key: IDBValidKey) => new TextEncoder().encode(`${store}\n${JSON.stringify(key)}`);

async function sealValue(key: CryptoKey, ad: Uint8Array, value: unknown): Promise<Uint8Array> {
  return sealBytes(key, ad, new TextEncoder().encode(JSON.stringify(toJson(value))));
}

async function sealBytes(key: CryptoKey, ad: Uint8Array, pt: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ad as BufferSource }, key, pt as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

const NOT_OPENED = Symbol('not opened');

/** The record, or NOT_OPENED when `key` isn't the one it was sealed with. */
async function openValue(key: CryptoKey, ad: Uint8Array, sealed: Uint8Array): Promise<unknown> {
  const pt = await openBytes(key, ad, sealed);
  if (pt === NOT_OPENED) return NOT_OPENED;
  return fromJson(JSON.parse(new TextDecoder().decode(pt)));
}

async function openBytes(key: CryptoKey, ad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array | typeof NOT_OPENED> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: ad as BufferSource }, key, sealed.slice(12) as BufferSource));
  } catch {
    return NOT_OPENED;
  }
}

/** A record as stored, as text: to tell whether it changed between two reads. */
const snapshot = (raw: unknown) => JSON.stringify(toJson(raw));

/**
 * What IndexedDB keeps as is, written as JSON: bytes, Maps, Sets, dates, non-finite numbers and
 * undefined get a tag. A plain object with a key starting with "$" is wrapped so it can't be
 * mistaken for a tag.
 */
function toJson(v: unknown): unknown {
  if (v === undefined) return { $u: 1 };
  if (typeof v === 'number') return Number.isFinite(v) ? v : { $n: String(v) };
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Uint8Array) return { $b: b64(v) };
  if (v instanceof ArrayBuffer) return { $ab: b64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $b: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (v instanceof Date) return { $d: v.getTime() };
  if (v instanceof Map) return { $m: [...v].map(([k, x]) => [toJson(k), toJson(x)]) };
  if (v instanceof Set) return { $s: [...v].map(toJson) };
  if (Array.isArray(v)) return v.map(toJson);
  const o: Record<string, unknown> = {};
  let tagged = false;
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    if (k.startsWith('$')) tagged = true;
    o[k] = toJson(x);
  }
  return tagged ? { $o: o } : o;
}

function fromJson(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(fromJson);
  const o = v as Record<string, unknown>;
  if ('$u' in o) return undefined;
  if ('$n' in o) return Number(o.$n);
  if ('$b' in o) return unb64(o.$b as string);
  if ('$ab' in o) return unb64(o.$ab as string).buffer;
  if ('$d' in o) return new Date(o.$d as number);
  if ('$m' in o) return new Map((o.$m as [unknown, unknown][]).map(([k, x]) => [fromJson(k), fromJson(x)]));
  if ('$s' in o) return new Set((o.$s as unknown[]).map(fromJson));
  const src = '$o' in o ? (o.$o as Record<string, unknown>) : o;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(src)) out[k] = fromJson(x);
  return out;
}

function b64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class IdbKeystore implements DeviceKeystore {
  constructor(private db: Db) {}
  get(key: string) { return this.db.get<Uint8Array>('keystore', key); }
  put(key: string, value: Uint8Array) { return this.db.put('keystore', value, key); }
  delete(key: string) { return this.db.del('keystore', key); }
  keys(prefix?: string) { return this.db.keys('keystore', prefix); }
}

interface EphemeralEntry { v: Uint8Array; exp?: number }

class IdbEphemeral implements EphemeralKeyStore {
  constructor(private db: Db) {}
  async get(key: string) {
    const e = await this.db.get<EphemeralEntry>('ephemeral', key);
    if (!e) return undefined;
    if (e.exp !== undefined && e.exp <= Date.now()) { await this.delete(key); return undefined; }
    return e.v;
  }
  async put(key: string, value: Uint8Array, options?: { expiresAt?: number }) {
    await this.db.put('ephemeral', { v: value, exp: options?.expiresAt } satisfies EphemeralEntry, key);
  }
  async take(key: string) {
    const v = await this.get(key);
    if (v) await this.delete(key);
    return v;
  }
  delete(key: string) { return this.db.del('ephemeral', key); }
  async purgeExpired(now = Date.now()) {
    let n = 0;
    for (const k of await this.db.keys('ephemeral')) {
      const e = await this.db.get<EphemeralEntry>('ephemeral', k);
      if (e?.exp !== undefined && e.exp <= now) { await this.delete(k); n++; }
    }
    return n;
  }
  keys(prefix?: string) { return this.db.keys('ephemeral', prefix); }
}

function openRaw(name: string, factory: IDBFactory, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? factory.open(name) : factory.open(name, version);
    let gaveUp = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (db.objectStoreNames.contains(s)) continue;
        if (s === 'messages') {
          const os = db.createObjectStore(s, { keyPath: ['groupId', 'id'] });
          os.createIndex('byGroup', ['groupId', 'ts']);
        } else db.createObjectStore(s);
      }
    };
    req.onsuccess = () => {
      clearTimeout(t);
      if (gaveUp) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(t);
      reject(req.error);
    };
    // An older tab holds the database open at the old version and doesn't close it.
    req.onblocked = () => {
      t ??= setTimeout(() => {
        gaveUp = true;
        reject(new Error(BLOCKED_MESSAGE));
      }, BLOCKED_MS);
    };
  });
}

export function idbDevice(db: Db): DeviceStorage {
  return { keystore: new IdbKeystore(db), ephemeral: new IdbEphemeral(db) };
}
