/**
 * One signed-in account in this browser: Keyhold chat over the GitHub provider, the local
 * stores, and a polling loop that keeps chats up to date without burning the rate limit.
 */
import { githubProvider, toAddress, loginOf, retryAfterOf, inParallel } from 'chat-over-github-provider';
import type { ChangeWatch, FetchFn } from 'chat-over-github-provider';
import { resolveFeatures } from 'keyhold/storage';
import type { DeviceStorage, StorageProvider } from 'keyhold/storage';
import {
  Chat,
  createDeviceIdentity,
  createRootKey,
  DirectoryWriter,
  IdentityRegistry,
  loadDeviceIdentity,
  newDeviceId,
  verifyDirectory,
  wipeRoot,
  fingerprint,
  backupRootKey,
  restoreRootKey,
  PersonalData,
  unsentMessages,
  spacesRunByLostKeys,
  type AppMessage,
  type MergeRule,
  type DeviceIdentity,
  type Group,
  type GroupEvent,
  type ReceivedMessage,
  type RootKey,
  type DeviceCertificate,
  type LookupResult,
} from 'keyhold/chat';
import type { AppContent, AttachmentRef } from 'keyhold/chat';
import { sha256, toHex } from 'keyhold/util';
import { generateRecoveryCode, parseRecoveryCode } from 'keyhold/keys';
import { hkdfAesKey, hkdfBytes } from 'keyhold/util';
import { CONFIG, installUrl } from '../config';
import { currentToken, SignedOutError, type AuthState } from './auth';
import { Activities, instrument, type Activity, type PlanStep, type Tracker } from './activity';
import { InboxSocket } from './inbox-socket';
import { Db, idbDevice } from './idb';
import {
  codeKey, hashPin, IDLE_LOCK_MS, LOCK_KEY, newDataKey, passkeyKey, passkeySalt, resumable, RESUME_KEY, sameBytes, unwrapDataKey, validPin, webauthn, wrapDataKey,
  type LockConfig, type PasskeyApi, type ResumeRecord,
} from './lock';
import { WorkGate } from './tab-lock';
import { servedType } from './mime';
import { ContactBook } from './contacts';
import { safeAvatar } from './group-avatar';
import { findAll, foldQuery, searchableText, type Range } from './search';

/** reset-elsewhere: this account's key was reset on another browser, so this browser's key is dead. */
/**
 * A new message from someone else that came while the app wasn't in front of the person (see
 * notify.ts). Locked, the app can't read it: it only knows that something new arrived.
 */
export type Arrival =
  | { locked: false; convo: string; groupId: string; title: string; dm: boolean; from: string; text: string }
  | { locked: true };

export type Phase = 'loading' | 'locked' | 'install' | 'new-identity' | 'restore' | 'ready' | 'error' | 'reset-elsewhere';

export interface MsgRecord {
  groupId: string;
  id: string;
  ts: number;
  from: string;
  fromFp: string;
  mine: boolean;
  kind: 'text' | 'attachment' | 'system';
  body?: string;
  file?: AttachmentRef;
  caption?: string;
  edited?: boolean;
  /** Edit messages already applied, so one that arrives again can't bring back older text. */
  editIds?: string[];
  deleted?: boolean;
  reactions?: Record<string, string[]>;
  /** Reaction messages already counted, so one that arrives twice can't toggle twice. */
  rxIds?: string[];
  /** The id of the message this one answers. */
  reply?: string;
  /** The device that sent it (absent on messages stored by older versions). */
  fromDevice?: string;
  /** Rule 2: this device sent a copy of it into the room that stayed (the copy's id). */
  movedTo?: string;
  /** This is such a copy: the original's id. */
  movedFrom?: string;
  /** A copy of a message forwarded from another chat (who wrote the original isn't said). */
  fwd?: boolean;
  /** Pinned to the top of the chat: by whom, and the pin message's time. */
  pinned?: { by: string; at: number };
  /** Time of the newest pin or unpin applied, so an older one delivered again can't undo it. */
  pinAt?: number;
}

/** An outgoing message that isn't in the chat yet. A file has a local preview until it's sent. */
export interface Sending {
  id: string;
  ts: number;
  body?: string;
  file?: File;
  preview?: string;
  caption?: string;
  failed?: string;
  /** Sent: the id it has in the chat. The bubble stays until the chat shows the real message. */
  sentId?: string;
  /**
   * The chat message keyhold encrypted and saved for it, once a send failed after that: Retry
   * posts this very message again (never a fresh one, which could arrive twice), Remove drops it.
   */
  msgId?: string;
  /** Size of the file, for a "Not sent" file found after a reload (only its name and size are known then). */
  size?: number;
  /** The id of the message this one answers. */
  reply?: string;
  /** A forwarded copy. */
  fwd?: boolean;
}

/** A reaction on its way out. `add` is what the person asked for; `sent` once GitHub has it. */
export interface Reacting {
  add: boolean;
  sent?: boolean;
}

/** What the chat list shows for a message: deleted text never shows there, and an edit shows its new text. */
export function previewText(m: MsgRecord): string {
  if (m.deleted) return 'Message deleted';
  if (m.kind === 'attachment' && m.file) return m.caption || (m.file.mime?.startsWith('image/') ? '📷 Photo' : `📎 ${m.file.name ?? 'file'}`);
  return m.body ?? '';
}

/** How long a finished action keeps its local state, so the screen never shows a gap before the stored copy appears. */
const SETTLE_MS = 2_000;
/** Pictures and files sent or opened here are kept in IndexedDB up to this much; the least recently viewed go first. */
export const FILES_KEPT_BYTES = 500 * 1024 * 1024;
const FILES_INDEX = 'files:index';
/** A kept file's "last viewed" is written again only after this long, so scrolling a chat doesn't write the index each time. */
const FILE_TOUCH_MS = 60 * 60_000;
/** A kept file: its chat room, size, and when it was last shown. */
interface KeptFile { g: string; n: number; t: number }
/** "Inviting @bob", "Inviting @bob and @carol", "Inviting @bob and 2 others". */
function inviteLabel(logins: string[]) {
  const [a, b] = logins;
  if (logins.length === 1) return `Inviting @${a}`;
  if (logins.length === 2) return `Inviting @${a} and @${b}`;
  return `Inviting @${a} and ${logins.length - 1} others`;
}
const JOIN_UNLOCK = 'Unlocking the encryption';
const JOIN_LOAD = 'Loading messages';
/** The steps of making a chat's repo, started by Keyhold's own storage calls. */
const NEW_ROOM: PlanStep[] = [
  { label: 'Creating a private repo', when: 'channel.createSpace' },
  { label: 'Setting up encryption', when: 'orderedLog.append' },
];

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface ChatRecord {
  groupId: string;
  invited: string[];
  createdAt: number;
  lastTs: number;
  lastText?: string;
  unread: number;
  hidden?: boolean;
  lastName?: string;
  /** Group picture (a data URL) from the newest admin meta message, kept for when the group state is gone. '' = removed. */
  avatar?: string;
  /** Sender's time of the meta message that set `avatar`: the newest wins, also across this account's browsers. */
  avatarAt?: number;
  deviceCount?: number;
  /** The room's repo, kept so the room can still be shown after its group state is gone. */
  space?: string;
  kind?: 'dm' | 'group';
  /** DM only: the other person. A conversation is the pair of people, across rooms. */
  peer?: string;
  /**
   * The room ended for good (closed, quit, removed, or reset: every admin reset their key, so
   * nobody can run it any more; `by` is that admin). Its history stays until Delete chat.
   */
  ended?: { how: 'closed' | 'moved' | 'quit' | 'removed' | 'reset'; by?: string; at: number };
  /**
   * This browser only: people of this room who reset their key and haven't been invited back
   * (address -> when this browser saw it). In a DM it pauses the chat until one side invites again.
   */
  resets?: Record<string, number>;
  /**
   * Delete chat: messages up to here were deleted. The time of the newest message the deleting
   * browser had (the senders' clocks, like every message's ts), never the deleting browser's clock.
   */
  clearedAt?: number;
  /** Synced with clearedAt: the newest message the deleting browser had, by id. */
  clearedId?: string;
  /**
   * This browser only: another browser deleted the chat, and this one hasn't caught up to the last
   * message that browser had (clearedId), so messages it fetches up to dropTo were deleted there.
   * Without dropUntil (a delete from an older app), the cut-off is by time only.
   */
  dropTo?: number;
  dropUntil?: string;
  /** This browser only: the newest read mark known (any browser), so later fetches don't count as unread. */
  readTo?: number;
  /** DM owner side: the other person quit. */
  peerLeft?: boolean;
  /**
   * This browser only: people whose invitation ended without them joining (declined, or it ran
   * out), until they are invited again.
   */
  notJoined?: string[];
  /** Ended and deleted: nothing of it is shown or kept, only this tombstone. */
  purged?: boolean;
  /** When it was deleted (synced, newest wins): a later rejoin outranks it. */
  purgedAt?: number;
  /**
   * Joined again after it ended for us (quit, removed, then invited back). The synced `ended` and
   * `purged` are set-once, so this, being newer, is what says they no longer hold (synced, newest wins).
   */
  rejoinedAt?: number;
  /**
   * This browser only (not synced): when this browser joined a chat the account was already in,
   * so earlier messages, which stay in each browser, aren't here.
   */
  joinedAt?: number;
  /**
   * The step of the group's log the account's browsers last saw (keyhold `Group.checkpoint`):
   * a new browser of ours joins only a log that holds it, on a branch descending from it (synced).
   */
  head?: { i: number; h: string };
}

/** What the chat list shows: a DM is one entry per person, whatever rooms it went through. */
/** A message search found, with where the query matched in its text. */
export interface SearchHit { m: MsgRecord; text: string; ranges: Range[] }
export interface SearchResult { convo: Convo; hits: SearchHit[] }

export interface Convo {
  key: string;
  dm: boolean;
  peer?: string;
  /** Rooms oldest first. */
  rooms: ChatRecord[];
  /** The room messages go to now. */
  live?: Group;
  /** The newest room that still has group state (live, or unavailable). */
  current?: Group;
  title: string;
  /** Group picture an admin set (data URL), if any. */
  avatar?: string;
  lastTs: number;
  lastText?: string;
  unread: number;
  /** Not live only because GitHub refuses us right now (it may come back): retrying, not ended. */
  unreachable?: boolean;
  /** Pinned to the top of the chat list (on all this account's browsers). */
  pinned?: boolean;
  /** Muted now (on every browser of this account): no notifications, sound or count. */
  muted?: Mute;
  /** Muted but @mentions get through: unread messages that mention me. */
  mentions?: number;
}

/**
 * A chat's mute, synced across this account's browsers (personal store, settings `mute:<key>`).
 * `until` 0 = until turned back on. `mentions`: messages that @mention me still notify.
 */
export interface Mute { until: number; mentions: boolean }
type MuteRecord = Mute & { on: boolean; at: number };

/** Does this text @mention this login (as a word, the way the chat shows @names)? */
export function mentionsLogin(text: string, login: string) {
  if (!login) return false;
  const l = login.replace(/[^a-z0-9-]/gi, '');
  return new RegExp(`(?<![\\w@./-])@${l}(?![\\w-]|@)`, 'i').test(text);
}

/** An accepted invitation as this browser remembers it until the chat is joined (kv `accepted:<key>`). */
interface KeptAccept {
  key: string;
  from: string;
  at: number;
  space?: string;
  details?: InviteDetails;
  rejoin?: boolean;
}

/** Shown when the group's keys are split and joining has to wait for an admin's app. */
export const UNSAFE_JOIN = 'Can’t join this group safely right now. The admin has been told.';

export interface PendingInvite {
  key: string;
  /** The chat's repo, once it shows up among the repos we can open. */
  space?: string;
  from: string;
  /**
   * invited: waiting for the user to accept or decline. joining: accepted, trying to join now.
   * waiting: asked the inviter's app to confirm our identity. error: the last try failed.
   * unsafe: the group's keys are split and no admin settled it yet (tried again in the background).
   */
  status: 'invited' | 'joining' | 'waiting' | 'error' | 'unsafe';
  /** When the inviter sent it (from the inbox), to tell it apart from a later close. */
  created?: number;
  /** Accepting answered 404/410: the repo or invitation is gone. */
  gone?: boolean;
  /** The GitHub invitation id, while it isn't accepted yet. The inbox doesn't name the repo. */
  pointer?: string;
  /** The invite inbox entry that told us about it. */
  noticeId?: string;
  error?: string;
  since: number;
  /** When the person pressed Accept here: others show "joined" at this time. */
  acceptedAt?: number;
  attempts: number;
  nextTry: number;
  dismissed?: boolean;
  /** This browser is joining it right now (others wait their turn: a few join at once). */
  busy?: boolean;
  /**
   * The account is already in this chat (another of our browsers made or joined it): this browser
   * is only catching up, nobody invited us.
   */
  mine?: boolean;
  /** What the inviter's app told us about the chat, sealed to our devices (absent from older apps). */
  details?: InviteDetails;
  /** Invited back to a room that had ended for us: joining it again lifts that end. */
  rejoin?: boolean;
  /**
   * The inviter reset their key since this account last talked to them: accepting the invitation
   * also trusts their new key (the card says so first).
   */
  keyReset?: boolean;
}

/**
 * The invite note: sealed by Keyhold to the invitee's device pre-keys, so only their apps can read
 * it before accepting. The Worker and GitHub see only ciphertext. The real name shows once joined.
 */
export interface InviteDetails {
  kind: 'dm' | 'group';
  /** Group name (encrypted like everything else in the chat). */
  name?: string;
  /** People already in the group, the inviter included. */
  people?: number;
  /** The invitee reset their key and this invites the new key back. */
  afterReset?: boolean;
}

/** One person on the Contacts screen. */
export interface Person {
  address: string;
  login: string;
  /** The DM with them (the live one if there is one). */
  dm?: Convo;
  /** Groups you share. */
  groups: Convo[];
  blocked: boolean;
  firstSeen?: number;
}

/** What their public directory says about a person, against the key this account trusts for them. */
export interface PeerInfo {
  address: string;
  /** key-changed: they publish another key than the trusted one (a key reset). */
  status: LookupResult['status'] | 'error';
  fingerprint?: string;
  /** When this account first saw their key (any of its browsers). */
  firstSeen?: number;
  error?: string;
}

const ROOT_BACKUP_INFO = 'keyhold-chat-web/v1/root-backup';
/** The vault item with the root key sealed by a passkey's PRF secret, and its key's HKDF info. */
const ROOT_PASSKEY_ITEM = 'root-passkey';
const rootPasskeyKey = (secret: Uint8Array) => hkdfAesKey(secret, 'chat-web/v1/root-backup/passkey', ['encrypt', 'decrypt']);
/** The account key K for the personal store in the home repo, derived from the root key. */
const PERSONAL_KEY_INFO = 'keyhold-chat-web/v1/personal-store';
const PERSONAL_KEY_SLOT = 'chat-web/personal-key';
/** This browser saw the app installed, with this home repo (kv). */
const INSTALL_KEY = 'install';
/**
 * Readable while locked: hashes of the repos of muted chats (-> until, 0 = no end), so the lock
 * screen's "something new" stays quiet for them. Only hashes: no chat names or repo names.
 */
const QUIET_KEY = 'quiet';
async function quietHash(space: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`chat-web/v1/quiet:${space.toLowerCase()}`)));
  return [...d.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** Snapshots of what this browser last wrote to the synced store (kv). */
const PUSHED_KEY = 'sync:pushed';
const PINNED_CHATS_KEY = 'pinned-chats';
/** How many deleted message ids each room remembers (see applyClear). */
const CLEARED_IDS_KEPT = 5000;

/**
 * Message history backup, in the synced store (collection `history`): one record per chat room
 * per month, `{ g: groupId, 'm:<id>': message }`. Every browser of the account writes what it
 * stores and reads what the others wrote, so a new browser (or the app on a new address) gets the
 * chat's earlier messages. Only decrypted messages go there, never keys. Deleting a chat or a
 * message clears it there too.
 */
const histBucket = (groupId: string, ts: number) => `${groupId}:${new Date(ts).toISOString().slice(0, 7)}`;
/** Local notes ("You joined") are this browser's own; notes made from a chat message are kept. */
const backable = (m: MsgRecord) => !(m.kind === 'system' && m.id.startsWith('sys-'));
/** Fields an incoming message of a known type must have, of the right kinds (newer types pass). */
function wellFormed(msg: Record<string, unknown>): boolean {
  const str = (v: unknown, max = 1 << 20) => typeof v === 'string' && v.length <= max;
  const opt = (v: unknown, max?: number) => v === undefined || str(v, max);
  if (typeof msg.ts !== 'number' || !Number.isFinite(msg.ts)) return false;
  if ('ref' in msg && !str(msg.ref, 200)) return false;
  if (!opt(msg.reply as unknown, 200)) return false;
  switch (msg.t) {
    case 'text': return str(msg.body);
    case 'attachment': {
      const f = msg.file as Record<string, unknown> | null;
      return !!f && typeof f === 'object' && str(f.ref, 500) && opt(f.name, 1000) && opt(f.mime, 200) && opt(msg.caption);
    }
    case 'edit': return str(msg.body);
    case 'react': return str(msg.emoji, 64);
    case 'pin': return typeof msg.on === 'boolean';
    case 'delete': case 'receipt': return str(msg.ref, 200);
    default: return true;
  }
}

function histValue(m: MsgRecord): Record<string, unknown> {
  const { groupId: _g, id: _i, ...rest } = m;
  // In one order, so two browsers that counted the same reactions back up the same thing.
  if (rest.rxIds) rest.rxIds = [...rest.rxIds].sort();
  return rest;
}
/** JSON with sorted keys and no undefined, to compare a message with what the backup holds. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canon(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
/** What each synced chat field does when two browsers change it at once. */
// `ended` stays set-once for older apps; `endedLast` (newest wins) is the end after a rejoin.
const CHAT_RULES: Record<string, MergeRule> = { space: 'once', kind: 'once', peer: 'once', name: 'once', createdAt: 'once', ended: 'once', clearedAt: 'max', peerLeft: 'once', purged: 'once', purgedAt: 'max', rejoinedAt: 'max' };
/**
 * The sync schedule: how often each kind of check runs. One sync step (tick) reads it; the loop
 * only decides when to call that step. The mock build (tests) runs the same schedule on a faster
 * clock, and can ask for a step right away with window.__chat.syncNow(), so tests never wait on
 * real-world timers. Production timings are the numbers below, unscaled.
 */
const SCHEDULE_SCALE = CONFIG.mock ? ((globalThis as { __syncScale?: number }).__syncScale ?? 0.1) : 1;
const at = (ms: number) => Math.round(ms * SCHEDULE_SCALE);
const LOOP_MS = at(1_500);
const ACTIVE_POLL_MS = at(4_000);
const IDLE_POLL_MS = at(20_000);
const WARM_POLL_MS = at(6_000);
const HIDDEN_POLL_MS = at(90_000);
const INVITE_POLL_MS = at(15_000);
const INVITE_PENDING_POLL_MS = at(5_000);
const PERSONAL_FLUSH_MS = at(2_000);
const PERSONAL_PULL_MS = at(8_000);
const PERSONAL_FULL_PULL_MS = at(30_000);
const FULL_SYNC_ACTIVE_MS = at(12_000);
/** A quiet chat's folders are listed in full this often (its change check runs far more often). */
const FULL_SYNC_IDLE_MS = at(10 * 60_000);
const FULL_SYNC_WARM_MS = at(30_000);
/**
 * A tab in the background lists its chats in full this rarely: enough that a message GitHub's
 * change answers missed (they can lag) still arrives before the mail cursor moves past its day.
 */
const FULL_SYNC_HIDDEN_MS = at(30 * 60_000);
const SPACE_SCAN_MS = at(60_000);
const SPACE_SCAN_PENDING_MS = at(15_000);
const INVITE_RETRY_MS = at(10_000);
/** After Accept, GitHub can take a while to list the chat's repo: look again after each of these. */
const FIND_CHAT_WAITS_MS = [2_000, 3_000, 5_000, 8_000].map((ms) => (CONFIG.mock ? ms / 100 : ms)); // real waits, not the sync schedule
/** An accepted invitation is remembered this long (also over a reload) while its chat hasn't shown up. */
const ACCEPTED_KEPT_MS = 30 * 60_000;
const INVITE_RETRY_MAX_MS = at(3 * 60_000);
/**
 * A send skips its own sync when the chat was synced less than this long ago. Longer than the
 * gap between two syncs of the chat on screen (FULL_SYNC_ACTIVE_MS plus a poll and a slow
 * request), so a send from an open chat nearly always goes straight out.
 */
const SEND_FRESH_MS = 20_000;
/**
 * How long a message waits before it goes into the backup. Each write rewrites the chat's whole
 * month (one commit in the home repo), so changes are gathered for a while and written together.
 * A message this browser sent goes after HIST_OWN_MS. One from someone else reaches every browser
 * of the account: each waits HIST_OTHER_MS plus a random part, so usually the first one's write
 * has been read by the others by then and they don't write it again. Deletions go at once.
 */
const HIST_OWN_MS = at(30_000);
const HIST_OTHER_MS = at(60_000);
/** How often members' directories are read again (how soon a key reset shows), and this account's own. */
const DIRECTORY_RECHECK_MS = 15 * 60_000;
/** Set in localStorage by a key reset, until the new identity's app has cleaned up after the old key. */
const RESET_FLAG = 'kh.keyReset';
/** A read of our own directory that shows another key is read again after this, before stopping. */
const OWN_KEY_CONFIRM_MS = at(60_000);
const JOINS_AT_ONCE = 3;
/** Files kept across reloads by content hash (see blobStore), and how many before starting over. */
const BLOB_PREFIX = 'blob:';
const BLOBS_KEPT_MAX = 1500;
const BLOB_PRUNE_MS = 60 * 60_000;
/** A GitHub read that has not answered by then is given up (and retried by the next step). */
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * A read's first try gives up sooner and is then asked again once (with the full wait). On a
 * phone, GitHub requests sometimes hang all together until they time out, while a new request
 * goes through; answers that arrive at all came in about 2 s there (Connection box, 2026-12-01).
 */
/** After GitHub stalls, its calls go through the Worker's relay this long before trying GitHub again. */
const RELAY_FOR_MS = 10 * 60_000;
const FIRST_TRY_MS = CONFIG.mock ? 2_000 : 8_000; // mock: past the short holds scenarios use to keep a request in flight
/** An answer slower than this is listed in Settings > Connection. */
const SLOW_REQUEST_MS = 5_000;
/**
 * Writes can carry a picture over a slow link: more time, then the same, plus time for the body
 * at a slow upload speed (a 10 MB attachment is about 13 MB of base64). The timer stops when the
 * answer starts, so downloads are never cut off part way.
 */
const WRITE_TIMEOUT_MS = 90_000;
const WRITE_SLOWEST_BYTES_PER_S = 16_000;
/** Chats checked at once in a sync step: each check is a GitHub round trip, slow on a phone. */
const CHECKS_AT_ONCE = 8;
// Rotation itself is weekly (keyhold DEFAULT_PREKEYS); this is only how often to look.
const PREKEY_CHECK_MS = at(10 * 60_000);
/** Locked: how often the list of chat repos is read again (chats joined on another browser). */
const LOCKED_LIST_MS = at(10 * 60_000);
/** A chat GitHub refuses us (maybe for a moment) is tried again after this, then less and less often. */
const LOST_RETRY_MS = at(60_000);
const LOST_RETRY_MAX_MS = at(30 * 60_000);
/**
 * An own chat repo with nothing in it (a creation that stopped before its first log entry, on a
 * browser that won't finish it) is deleted once it has looked empty this long. Real time: another
 * browser making a chat fills its repo within seconds.
 */
const ORPHAN_MS = 10 * 60_000;
/** A rate limit without a stated wait pauses syncing this long. */
const RATE_PAUSE_MS = at(60_000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const loginFrom = (address: string) => {
  try {
    return loginOf(address);
  } catch {
    return address;
  }
};

/** fetch's own failure: no connection (asleep, offline), not an answer from GitHub. Chrome, Safari, Firefox. */
export const isNetworkError = (e: unknown) => e instanceof TypeError && /failed to fetch|load failed|networkerror/i.test(e.message);

/** GitHub's rate limit (primary or secondary), from a keyhold error or a raw answer. */
export const isRateLimit = (e: unknown) => {
  const code = (e as { code?: unknown } | undefined)?.code;
  const m = e instanceof Error ? e.message : String(e);
  return code === 'too_many_attempts' || /rate limit|secondary limit|\b429\b/i.test(m);
};

/** How long the error says to wait, in ms, if it says (read defensively: providers may add it). */
export function retryAfterMs(e: unknown): number | undefined {
  const s = retryAfterOf(e); // the provider's RateLimitError: seconds, like the header
  if (s !== undefined && s > 0) return s * 1000;
  const x = e as { retryAfter?: unknown; retryAfterMs?: unknown } | undefined;
  if (typeof x?.retryAfterMs === 'number' && x.retryAfterMs > 0) return x.retryAfterMs;
  if (typeof x?.retryAfter === 'number' && x.retryAfter > 0) return x.retryAfter * 1000; // seconds, like the header
  return undefined;
}

const OFFLINE = 'Offline. Retrying…';
/** How long a dropped connection may last before the app says it is offline. */
const OFFLINE_GRACE_MS = 10_000;

export function describeError(e: unknown): string {
  if (isNetworkError(e)) return OFFLINE;
  if (isRateLimit(e)) return 'GitHub rate limit reached. Wait a few minutes and try again.';
  return e instanceof Error ? e.message : String(e);
}

export class Session {
  phase: Phase = 'loading';
  error?: string;
  readonly address: string;
  readonly login: string;
  homeRepo = CONFIG.homeRepo;
  installationId?: number;
  /** chat-home exists but the install doesn't include it. */
  homeNotSelected = false;
  db!: Db;
  device!: DeviceStorage;
  provider!: StorageProvider & { client: { requests: number }; changes: ChangeWatch };
  registry!: IdentityRegistry;
  /** The key this account trusts for each person it talks to (synced). */
  contacts!: ContactBook;
  identity?: DeviceIdentity;
  chat?: Chat;
  records = new Map<string, ChatRecord>();
  groupErrors = new Map<string, string>();
  /** When each chat's current problem started: a dropped connection is shown only if it lasts. */
  private errorSince = new Map<string, number>();
  private setGroupError(id: string, message: string) {
    if (!this.groupErrors.has(id)) this.errorSince.set(id, Date.now());
    this.groupErrors.set(id, message);
    // Shown once the grace is over, even if nothing else changes by then.
    if (message === OFFLINE) setTimeout(() => this.bump(), OFFLINE_GRACE_MS + 50);
  }
  private clearGroupError(id: string) {
    this.groupErrors.delete(id);
    this.errorSince.delete(id);
  }
  /**
   * The chat's problem to show, if any. A phone that wakes a tab finds its connections dropped:
   * the first requests fail and the next ones work, so "Offline" waits a few seconds to be true.
   */
  chatWarning(id: string): string | undefined {
    const e = this.groupErrors.get(id);
    if (e === OFFLINE && Date.now() - (this.errorSince.get(id) ?? 0) < OFFLINE_GRACE_MS) return undefined;
    return e;
  }
  rateRemaining?: number;
  /** GitHub asked us to slow down: the timed sync steps wait until then (syncNow doesn't). */
  rateLimitedUntil = 0;
  /** GitHub no longer accepts this sign-in (the refresh token is dead): the app shows sign-in. */
  signedOut = false;
  /** The conversation on screen. */
  activeConvo?: string;
  lastPollError?: string;
  /**
   * Catching up: from opening until the first full sync step is done, and again after the tab is
   * shown (switching back to a phone). Not the routine syncs while the tab stays open (the open
   * chat is listed in full every few seconds, busy chats often): with a few chats those overlap
   * and the dot would never rest.
   */
  syncing(): boolean {
    return this.phase === 'ready' && (this.catchingUp || this.loadingChats());
  }
  private catchingUp = true;
  private wokeAt = 0;
  /** Messages on their way out, per group, for the "sending…" bubble and the failed state. */
  sending = new Map<string, Sending[]>();
  /** Reactions on their way out, by `groupId/messageId/emoji`. Shown at once, faded until sent. */
  reacting = new Map<string, Reacting>();
  /** Messages being deleted, by `groupId/messageId`. */
  deleting = new Set<string>();
  /** My edits on their way out: chat id/message id -> the new text. */
  editing = new Map<string, { body: string }>();
  /** Pins and unpins on their way out (`groupId/messageId` -> on). */
  pinning = new Map<string, boolean>();
  /** Chats pinned to the top of the list, by conversation key, with when that was last changed. */
  pinnedChats = new Map<string, { on: boolean; at: number }>();
  /** Slow chat-wide actions in progress (close, quit, block), by conversation key: what is happening. */
  chatBusy = new Map<string, string>();
  /** Slow actions as steps, for the progress views (everything goes through GitHub, so most take seconds). */
  readonly activities = new Activities(() => this.bump());
  /** Decrypted attachments this tab has opened or sent, by blob ref. */
  private files = new Map<string, Promise<Blob>>();
  /** What the `files` store holds (read once from kv), and the queue its changes go through one at a time. */
  private keptIndex?: Promise<Map<string, KeptFile>>;
  private keptWork: Promise<unknown> = Promise.resolve();

  // ---- new-message alerts (notify.ts shows them) ----

  /** Told of each new message from someone else that comes while nobody is looking at the app. */
  onArrival?: (a: Arrival) => void;
  /** Told just before the app locks, so what was shown of the messages (notifications) goes too. */
  onLocking?: () => Promise<void> | void;
  /** Messages in the open chat that came while the app wasn't in front (they don't count as unread there). */
  private awayOpen = 0;
  /** A first sync step has run: what it caught up on (after a reload) isn't new. */
  private settled = false;
  /** Locked: something arrived on GitHub since the lock screen opened. No details: the keys are put away. */
  lockedNew = false;
  /** Chat mutes by conversation key (also off ones: their time orders changes across browsers). */
  private mutes = new Map<string, MuteRecord>();
  /** Muted chats that let @mentions through: how many unread messages mention me, by conversation. */
  private mentioned = new Map<string, number>();

  /** Is the person looking at the app: the tab shown and its window in front? */
  looking(): boolean {
    if (this.env.looking) return this.env.looking();
    return document.visibilityState !== 'hidden' && (typeof document.hasFocus !== 'function' || document.hasFocus());
  }
  /** For the tab title and icon: unread messages, plus those that came into the open chat while away. */
  get newCount(): number {
    if (this.phase !== 'ready') return 0;
    return this.conversations().reduce((n, c) => n + (c.muted ? c.mentions ?? 0 : c.unread), 0) + this.awayOpen;
  }
  /** The person is looking again: the open chat's messages are seen. */
  backInView() {
    if (!this.awayOpen) return;
    this.awayOpen = 0;
    this.bump();
  }
  /** A message from someone else, not read yet (here or on another browser). Counts it, and tells onArrival when nobody looks. */
  private arrived(g: Group, r: ChatRecord, from: string, text: string) {
    const on = this.onScreen(g.id);
    const key = this.convoKey(r);
    const mute = this.muteOf(key);
    const mention = !!mute?.mentions && mentionsLogin(text, this.login);
    if (!on) {
      r.unread++;
      if (mention) this.mentioned.set(key, (this.mentioned.get(key) ?? 0) + 1);
    }
    if (!this.settled || this.looking()) return;
    // Muted: counted in the chat list only, nothing else (an @mention of me gets through if allowed).
    if (mute && !mention) return;
    if (on) this.awayOpen++;
    const c = this.convo(key);
    try {
      this.onArrival?.({ locked: false, convo: key, groupId: g.id, title: c ? (c.dm ? `@${c.title}` : c.title) : 'New message', dm: c?.dm ?? r.kind === 'dm', from: loginFrom(from), text });
    } catch {
      /* showing it is best effort */
    }
  }

  // ---- locked: only "something new" ----

  /** Each chat repo's newest commit seen while locked, and the ETag of the last "anything since?". */
  private lockedHeads = new Map<string, { sha?: string; etag?: string }>();
  private lockedListed = 0;
  private lockedLast = 0;
  private lockedKick?: () => void;

  /**
   * While locked, every so often: has someone else written a message to one of the chat repos?
   * It needs only the GitHub sign-in, not the keys: GitHub says which repos changed, which files
   * (mail/ is messages; log/ alone is a key change or a join) and who pushed. Reads only.
   */
  private async lockedStep() {
    if (this.phase !== 'locked' || this.stopped) return;
    this.lockedLast = Date.now();
    if (!this.provider) {
      const known = await this.db.get<{ homeRepo: string }>('kv', INSTALL_KEY);
      if (!known) return;
      this.homeRepo = known.homeRepo;
      this.makeStorage();
    }
    if (Date.now() - this.lockedListed >= LOCKED_LIST_MS) {
      const spaces = await this.provider.channel.listSpaces();
      this.lockedListed = Date.now();
      for (const s of spaces) if (!this.lockedHeads.has(s)) this.lockedHeads.set(s, {});
      for (const s of [...this.lockedHeads.keys()]) if (!spaces.includes(s)) this.lockedHeads.delete(s);
    }
    const me = this.login.toLowerCase();
    let found = false;
    const quiet = (await this.db.get<Record<string, number>>('kv', QUIET_KEY).catch(() => undefined)) ?? {};
    const hushed = async (space: string) => {
      const until = quiet[await quietHash(space)];
      return until !== undefined && (until === 0 || until > Date.now());
    };
    await inParallel([...this.lockedHeads], async ([space, h]) => {
      const [ow, re] = space.split('/').map(encodeURIComponent) as [string, string];
      const repo = `/repos/${ow}/${re}`;
      if (!h.sha) {
        // The starting point: only what comes after it is new.
        const r = await this.ghJson<{ sha?: string }[]>(`${repo}/commits?per_page=1`);
        h.sha = r.status === 200 && Array.isArray(r.data) ? r.data[0]?.sha : undefined;
        return;
      }
      const r = await this.ghFetch(`${CONFIG.api}${repo}/compare/${h.sha}...HEAD`, { headers: { Accept: 'application/vnd.github+json', ...(h.etag ? { 'If-None-Match': h.etag } : {}) } });
      if (r.status === 304) return;
      const t = await r.text();
      if (r.status !== 200) {
        // History rewritten or the repo gone: start again from its newest commit.
        h.sha = h.etag = undefined;
        return;
      }
      const d = (t ? JSON.parse(t) : {}) as { status?: string; total_commits?: number; commits?: { sha?: string; author?: { login?: string } | null; committer?: { login?: string } | null }[]; files?: { filename?: string; status?: string }[] };
      const commits = d.commits ?? [];
      const tip = commits[commits.length - 1]?.sha;
      if (d.status !== 'ahead' || !tip) {
        h.etag = r.headers.get('etag') ?? undefined;
        return;
      }
      // Someone else's push (not this account's other browsers) that added mail. GitHub lists at
      // most 300 files and 250 commits: past that it can't tell, and counts it as new.
      const others = commits.some((c) => (c.author?.login ?? c.committer?.login ?? '').toLowerCase() !== me);
      const partial = !d.files || d.files.length >= 300 || (d.total_commits ?? 0) > commits.length;
      const mail = partial || d.files!.some((f) => f.filename?.startsWith('mail/') && f.status !== 'removed');
      if (others && mail && !(await hushed(space))) found = true;
      h.sha = tip;
      h.etag = undefined;
    }, CHECKS_AT_ONCE);
    if (!found || this.phase !== 'locked') return;
    this.lockedNew = true;
    this.bump();
    if (!this.looking()) {
      try {
        this.onArrival?.({ locked: true });
      } catch {
        /* best effort */
      }
    }
  }

  /** The locked app's own small loop: a look at GitHub every little while (slower when hidden). */
  private async lockedLoop() {
    while (this.phase === 'locked' && !this.stopped) {
      const every = document.visibilityState === 'hidden' ? HIDDEN_POLL_MS : IDLE_POLL_MS;
      if (Date.now() - this.lockedLast >= every) await this.lockedStep().catch((e) => (this.lastPollError = this.noteError(e)));
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, LOOP_MS);
        this.lockedKick = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
    this.lockedKick = undefined;
  }

  private version = 0;
  private listeners = new Set<() => void>();
  private stopped = false;
  /** This tab's work in progress (GitHub calls, IndexedDB), so a stop can wait for it to finish. */
  private gate = new WorkGate();
  private gated = false;
  /** The sync loop, while it runs. */
  private looping?: Promise<void>;
  /** Set by stop(): resolves once the work running at the stop has finished. */
  private quiescing?: Promise<boolean>;
  private lastCheck = new Map<string, number>();
  private etags = new Map<string, string>();
  private lastInvites = 0;
  private lastSpaceScan = 0;
  private invites = new Map<string, PendingInvite>();
  /** Chats the user declined, so they don't come back on the next scan. */
  private declined = new Set<string>();
  /** When each chat last had a full sync, as a fallback for GitHub's slow change check. */
  private lastFullSync = new Map<string, number>();
  private kick?: () => void;
  /** syncNow() callers waiting for the next sync step to finish. */
  private afterTick: (() => void)[] = [];
  /** People this account blocked: their invitations are declined by themselves. */
  blocked = new Set<string>();
  /** Rooms to end once the current sync is done (a close arrived while syncing). */
  private toEnd = new Map<string, NonNullable<ChatRecord['ended']>>();
  private userIds = new Map<string, Promise<number | undefined>>();
  /** Chat list, marks, blocks and declines shared by all this account's browsers (home repo). */
  personal?: PersonalData;
  syncError?: string;
  private pushed = new Map<string, string>();
  private lastPull = 0;
  private lastFullPull = 0;
  private lastFlush = 0;
  private lastClosures = 0;
  private lastPreKey = 0;
  private rounds = 0;
  /** Start-up read of the synced store, running after the chat is on screen. */
  private syncStarting?: Promise<unknown>;
  private hasSyncKey = false;
  private syncReady = false;
  /** Opened from the stored install check; it gets checked once the chat shows. */
  private verifyInstall = false;
  /** Live connection to the invite inbox; while it is up the inbox isn't polled. */
  private inbox?: InboxSocket;
  private peers = new Map<string, Promise<PeerInfo>>();
  /** Chats GitHub refuses us for now: when to try again, and the wait after that. */
  private lost = new Map<string, { next: number; delay: number; since: number }>();
  /** Synced-store writes on their way into the queue (PersonalData.set is async). */
  private inflight = new Set<Promise<unknown>>();
  /** Snapshots whose change is queued, not yet written. */
  private queuedSnaps = new Map<string, string>();
  /** Snapshots known written (persisted as PUSHED_KEY). */
  private saved = new Map<string, string>();
  private syncOpen?: Promise<void>;

  constructor(
    readonly auth: AuthState,
    /** What a browser provides. The app uses the defaults; the no-browser tests pass their own per simulated browser. */
    private readonly env: { token?: (force: boolean) => Promise<string>; indexedDB?: IDBFactory; passkeys?: PasskeyApi; rpId?: string; looking?: () => boolean } = {},
  ) {
    this.login = auth.login.toLowerCase();
    this.address = toAddress(this.login);
  }

  // ---- store plumbing (React subscribes with useSyncExternalStore) ----

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = () => this.version;
  bump() {
    this.version++;
    for (const l of this.listeners) l();
  }

  // ---- GitHub access ----

  /**
   * Recent GitHub and Worker requests, for Settings > Connection: how many answered, and the
   * last problems (failures, timeouts, slow answers). Paths only, never tokens or bodies.
   */
  readonly net = { since: Date.now(), ok: 0, failed: 0, slow: 0, totalMs: 0, problems: [] as { at: number; what: string; how: string; ms: number }[] };
  private noteNet(url: string, method: string, ms: number, how?: string) {
    const n = this.net;
    if (how) n.failed++;
    else {
      n.ok++;
      n.totalMs += ms;
      if (ms >= SLOW_REQUEST_MS) n.slow++;
    }
    if (!how && ms < SLOW_REQUEST_MS) return;
    let what = url;
    try {
      const u = new URL(url);
      what = `${method} ${u.host}${u.pathname.split('/').slice(0, 5).join('/')}`;
    } catch {
      /* keep it as it is */
    }
    n.problems.unshift({ at: Date.now(), what, how: how ?? 'slow', ms });
    n.problems.length = Math.min(n.problems.length, 20);
  }

  /** fetch with the current (refreshed) token, no HTTP cache, and rate-limit tracking. */
  ghFetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const read = !init.method || init.method === 'GET';
    const toGitHub = url.startsWith(CONFIG.api + '/');
    const go = async (force: boolean, firstTry = false) => {
      // After GitHub stalled on this connection, its calls go through the Worker's relay for a while.
      const relayed = toGitHub && Date.now() < this.relayUntil;
      const target = relayed ? `${CONFIG.worker}/gh${url.slice(CONFIG.api.length)}` : url;
      let token: string;
      try {
        token = await (this.env.token ?? currentToken)(force);
      } catch (e) {
        this.noteNet(CONFIG.worker + '/token', 'POST', 0, `sign-in refresh: ${(e as Error).message}`);
        if (e instanceof SignedOutError && !this.signedOut) {
          this.signedOut = true;
          this.bump();
        }
        throw e;
      }
      // A phone switching networks can leave a request hanging for minutes, and every chat's
      // sync with it: give up and let the next step try again, like any dropped connection.
      const ctl = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gaveUp = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctl.abort();
          reject(new DOMException('timed out', 'AbortError'));
        }, read ? (firstTry ? FIRST_TRY_MS : REQUEST_TIMEOUT_MS) : WRITE_TIMEOUT_MS + ((init.body?.length ?? 0) * 1000) / WRITE_SLOWEST_BYTES_PER_S);
      });
      const t = timer;
      const t0 = Date.now();
      try {
        // Raced with the timer too, in case the request ignores the abort.
        const r = await Promise.race([fetch(target, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` }, cache: 'no-store', signal: ctl.signal }), gaveUp]);
        this.noteNet(target, init.method ?? 'GET', Date.now() - t0, r.status >= 500 || r.status === 429 ? `HTTP ${r.status}` : undefined);
        return r;
      } catch (e) {
        this.noteNet(target, init.method ?? 'GET', Date.now() - t0, ctl.signal.aborted ? 'timed out' : (e as Error).message || String(e));
        if (toGitHub) this.relayAfter(relayed);
        if (ctl.signal.aborted) throw new TypeError('Failed to fetch (timed out)');
        throw e;
      } finally {
        clearTimeout(t);
      }
    };
    let r: Response;
    try {
      r = await go(false, read);
    } catch (e) {
      // A read that hung: often the phone's connection to GitHub stalled, and a new request gets
      // through on a fresh one, or through the relay it just switched to. Asked once more at once,
      // instead of a whole step later. (Writes are never sent twice.)
      const viaRelayNow = toGitHub && Date.now() < this.relayUntil;
      if (!read || !(e instanceof TypeError) || !(/timed out/.test(e.message) || viaRelayNow) || this.stopped) throw e;
      r = await go(false);
    }
    if (r.status === 401) r = await go(true);
    const left = r.headers.get('x-ratelimit-remaining');
    if (left !== null && url.startsWith(CONFIG.api)) this.rateRemaining = Number(left);
    if (r.status === 429 || (r.status === 403 && (left === '0' || r.headers.get('retry-after') !== null))) {
      const after = Number(r.headers.get('retry-after'));
      const reset = Number(r.headers.get('x-ratelimit-reset'));
      this.pauseFor(after > 0 ? after * 1000 : reset > 0 ? reset * 1000 - Date.now() : undefined);
    }
    return r;
  };

  /** Until when GitHub calls go through the Worker's relay (0: straight to GitHub). */
  relayUntil = 0;
  /**
   * A GitHub call failed at the network level (no answer, or hung). Straight to GitHub: use the
   * relay for a while, then try GitHub again. Through the relay: the Worker is unreachable too,
   * so go back to GitHub (the next stall switches again).
   */
  private relayAfter(relayed: boolean) {
    const was = this.relayUntil;
    this.relayUntil = relayed ? 0 : Date.now() + RELAY_FOR_MS;
    if ((was > Date.now()) !== (this.relayUntil > Date.now())) this.bump();
  }

  /** Slow down after a rate limit: the timed sync steps wait this long (at least). */
  private pauseFor(ms: number | undefined) {
    const until = Date.now() + Math.max(ms ?? RATE_PAUSE_MS, 1_000);
    if (until > this.rateLimitedUntil) this.rateLimitedUntil = until;
  }

  /** Remember what a failure means for the schedule; returns what to show. */
  private noteError(e: unknown): string {
    if (isRateLimit(e)) this.pauseFor(retryAfterMs(e));
    return describeError(e);
  }

  private async ghJson<T>(path: string): Promise<{ status: number; data?: T }> {
    const r = await this.ghFetch(CONFIG.api + path, { headers: { Accept: 'application/vnd.github+json' } });
    const t = await r.text();
    return { status: r.status, data: t ? (JSON.parse(t) as T) : undefined };
  }

  // ---- start-up ----

  async start() {
    // Every GitHub and Worker call goes through the gate, so a stop can wait for them and a
    // hand-over to another tab can keep this one from starting new ones.
    if (!this.gated) {
      this.gated = true;
      const ghFetch = this.ghFetch;
      this.ghFetch = (url, init) => this.gate.track(async () => readFully(await ghFetch(url, init)));
    }
    try {
      this.db = await Db.open(`keyhold-chat:${this.auth.id}`, this.env.indexedDB, {
        // Readable while locked: the lock itself, which repo is home, and the downloaded GitHub
        // files (ciphertext or signed public data, as on GitHub).
        plain: (store, key) => store === 'kv' && typeof key === 'string' && (key === LOCK_KEY || key === RESUME_KEY || key === INSTALL_KEY || key === QUIET_KEY || key.startsWith(BLOB_PREFIX)),
        gate: this.gate,
        onVersionChange: () => {
          // Another tab upgrades or deletes this browser's data: this one must not write any more.
          this.gate.fence();
          this.stop();
          this.phase = 'error';
          this.error = 'Reload to continue.';
          this.bump();
        },
      });
      this.device = idbDevice(this.db);
      this.lock = await this.db.get<LockConfig>('kv', LOCK_KEY);
      if (this.lock && (await this.resume())) await this.afterUnlock(true);
      else if (this.lock) {
        this.phase = 'locked';
        void this.lockedLoop();
      } else await this.decidePhase();
    } catch (e) {
      this.phase = 'error';
      this.error = describeError(e);
    }
    this.bump();
  }

  /**
   * The kept files are only a cache: past the cap, some go (by hash, so any of them), down to
   * three quarters of it. Checked at start and every hour, so a tab left open stays bounded and
   * a reload doesn't download everything again.
   */
  private async pruneBlobs() {
    this.lastBlobPrune = Date.now();
    try {
      const keys = await this.db.keys('kv', BLOB_PREFIX);
      if (keys.length <= BLOBS_KEPT_MAX) return;
      await this.db.delMany('kv', keys.slice(0, keys.length - Math.floor(BLOBS_KEPT_MAX * 0.75)));
    } catch {
      /* the next check tries again */
    }
  }
  private lastBlobPrune = 0;

  /** The provider needs the install: before it, GitHub hides every repo from the app. */
  private async makeProvider(withContacts = true) {
    if (!this.provider) this.makeStorage();
    if (!withContacts || this.registry) return;
    this.contacts = new ContactBook(this.db, loginFrom, (a) => {
      this.peers.delete(a);
      // Another browser of this account accepted their new key: take it here too.
      if (this.contacts.conflict(a)) void this.registry?.lookup(a).then((r) => this.settle(a, r)).catch(() => undefined).then(() => this.bump());
      this.bump();
    });
    await this.contacts.load();
    this.registry = new IdentityRegistry(this.provider.directory, this.contacts);
  }

  /** The GitHub storage alone: it reads nothing locked, so the recovery code can unlock with it. */
  private makeStorage() {
    this.provider = instrument(githubProvider({
      fetch: this.ghFetch as unknown as FetchFn,
      token: 'set-per-request',
      login: this.login,
      workerUrl: CONFIG.worker,
      apiBase: CONFIG.api,
      directoryRepo: CONFIG.directoryRepo,
      homeRepo: this.homeRepo,
      chatPrefix: CONFIG.chatPrefix,
      description: `End-to-end encrypted chat data. Only the members' chat app can read it. Open it at ${location.origin}`,
      // Log entries, directory entries and synced-store items, kept by content hash so a reload
      // downloads only what changed. Ciphertext or signed public data, as on GitHub.
      blobStore: {
        get: (sha) => this.db.get<Uint8Array>('kv', BLOB_PREFIX + sha),
        put: (sha, data) => this.db.put('kv', data, BLOB_PREFIX + sha),
      },
    }), this.activities) as typeof this.provider;
    void this.pruneBlobs();
  }

  async decidePhase() {
    // This browser saw the install before: open from what it stored and check GitHub after the
    // chat is on screen, so a reload needs no GitHub round trip before the first screen.
    const known = await this.db.get<{ homeRepo: string }>('kv', INSTALL_KEY);
    this.verifyInstall = !!known;
    if (known) this.homeRepo = known.homeRepo;
    else {
      if (!(await this.isInstalled())) {
        this.phase = 'install';
        return;
      }
      await this.db.put('kv', { homeRepo: this.homeRepo }, INSTALL_KEY);
    }
    await this.makeProvider();
    this.identity = await loadDeviceIdentity(this.device);
    if (this.identity) {
      await this.openChat();
      return;
    }
    const dir = await verifyDirectory(await this.provider.directory.read(this.address));
    this.phase = dir ? 'restore' : 'new-identity';
  }

  /** Polled from the install screen: move on as soon as the install shows up. */
  async pollInstall(): Promise<boolean> {
    if (this.phase !== 'install') return true;
    let ok = false;
    try {
      ok = await this.isInstalled();
    } catch {
      return false;
    }
    if (ok) await this.recheckInstall();
    return ok;
  }

  async recheckInstall() {
    this.phase = 'loading';
    this.bump();
    try {
      await this.decidePhase();
    } catch (e) {
      this.phase = 'error';
      this.error = describeError(e);
    }
    this.bump();
  }

  async isInstalled(): Promise<boolean> {
    const r = await this.ghJson<{ installations: { id: number; account: { login: string } }[] }>('/user/installations?per_page=100');
    if (r.status !== 200) throw new Error(`Could not check the app installation (${r.status})`);
    const mine = (r.data?.installations ?? []).find((i) => i.account.login.toLowerCase() === this.login);
    this.installationId = mine?.id;
    if (!mine) return false;
    // The home repo must be one the app can open. If it exists but wasn't selected in the
    // install, GitHub hides it from the app and the app can't create it either.
    // Accounts made before chat-home keep their keyhold-home.
    const legacy = await this.ghJson(`/repos/${this.login}/${CONFIG.legacyHomeRepo}`);
    const home = legacy.status === 200 ? legacy : await this.ghJson(`/repos/${this.login}/${CONFIG.homeRepo}`);
    if (home.status === 200) {
      this.homeRepo = legacy.status === 200 ? CONFIG.legacyHomeRepo : CONFIG.homeRepo;
      this.homeNotSelected = false;
      return true;
    }
    const created = await this.ghFetch(`${CONFIG.api}/user/repos`, {
      method: 'POST',
      headers: { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: CONFIG.homeRepo, private: true, auto_init: true, description: 'Private home of my end-to-end encrypted chat app (encrypted settings and key backup).' }),
    });
    this.homeNotSelected = created.status === 422;
    if (!this.homeNotSelected) this.homeRepo = CONFIG.homeRepo;
    return !this.homeNotSelected;
  }

  /** The install's settings page, where the user can add repos to it. */
  installSettingsUrl() {
    return this.installationId ? `https://github.com/settings/installations/${this.installationId}` : installUrl();
  }

  // ---- lock ----

  /** How this browser is locked, if it is (see lock.ts). */
  lock?: LockConfig;
  private pinFails = 0;

  private get passkeys(): PasskeyApi {
    return this.env.passkeys ?? ((globalThis as { __passkeys?: PasskeyApi }).__passkeys) ?? webauthn;
  }
  private get rpId() {
    return this.env.rpId ?? location.hostname;
  }
  /** This browser can make passkeys here. */
  get passkeysAvailable() {
    return this.passkeys.available();
  }
  /** The lock also encrypts this browser's data (a passkey that can). */
  get lockEncrypts() {
    return !!this.lock?.wrapPasskey;
  }
  /** The recovery code can open this browser's encrypted data (it had the sync key when the lock was set). */
  get codeUnlocks() {
    return !this.lock?.wrapPasskey || !!this.lock.wrapCode;
  }

  async unlockWithPasskey() {
    const l = this.lock;
    if (!l || l.kind !== 'passkey') return;
    const got = await this.passkeys.get({ rpId: this.rpId, credentialIds: l.credentialId ? [l.credentialId] : [], salt: await passkeySalt(this.auth.id) });
    if (l.wrapPasskey) {
      if (!got.secret) throw new Error('This passkey can’t open this browser’s data here. Use your recovery code.');
      const key = await unwrapDataKey(await passkeyKey(got.secret), l.wrapPasskey);
      got.secret.fill(0);
      if (!key) throw new Error('That passkey doesn’t open this browser’s data.');
      this.db.setKey(key);
    }
    await this.afterUnlock();
  }

  async unlockWithPin(pin: string) {
    const l = this.lock;
    if (!l || l.kind !== 'pin' || !l.pinSalt || !l.pinHash) return;
    if (!sameBytes(await hashPin(pin, l.pinSalt), l.pinHash)) {
      // Each wrong try waits a little longer. Only slows a person down: the PIN is a screen lock.
      this.pinFails++;
      await new Promise((r) => setTimeout(r, Math.min(this.pinFails, 10) * 300));
      throw new Error('Wrong PIN.');
    }
    this.pinFails = 0;
    await this.afterUnlock();
  }

  /** For a forgotten PIN or a passkey that isn't at hand: the recovery code opens the app too. */
  async unlockWithCode(codeText: string) {
    const l = this.lock;
    if (!l) return;
    const known = await this.db.get<{ homeRepo: string }>('kv', INSTALL_KEY);
    if (known) this.homeRepo = known.homeRepo;
    await this.makeProvider(false);
    const root = await this.unlockRoot(codeText);
    try {
      if (l.wrapPasskey) {
        if (!l.wrapCode) throw new Error('The recovery code can’t open this browser’s data. Use your passkey.');
        const raw = await hkdfBytes(root.secretKey, PERSONAL_KEY_INFO);
        const key = await unwrapDataKey(await codeKey(raw), l.wrapCode);
        raw.fill(0);
        if (!key) throw new Error('The recovery code can’t open this browser’s data. Use your passkey.');
        this.db.setKey(key);
      }
    } finally {
      wipeRoot(root);
    }
    await this.afterUnlock();
  }

  /** Last use of the unlocked app (a click, key, scroll or touch): the idle lock counts from it. */
  lastUse = Date.now();

  /**
   * Opened again within the lock time (the phone reloaded the page in the background): open as it
   * was, without asking. Only for a lock that doesn't encrypt this browser: an encrypting passkey
   * lock always asks again, because opening without it would need its key kept on disk, readable
   * by anyone who copies the browser's files (a tab closed while unlocked left it there for good).
   * Otherwise what was kept goes, and the app opens locked.
   */
  private async resume(): Promise<boolean> {
    const r = await this.db.get<ResumeRecord>('kv', RESUME_KEY).catch(() => undefined);
    if (r && !r.key && !this.lock?.wrapPasskey && resumable(r, this.lockIdleMs)) {
      this.lastUse = r.last;
      return true;
    }
    if (r) await this.forgetUnlocked();
    return false;
  }

  /** Unlocked now: keep the time (never a key), so a reload within the lock time opens straight away. */
  private async keepUnlocked() {
    if (!this.lock) return;
    this.lastUse = Date.now();
    if (this.lock.wrapPasskey) return void (await this.forgetUnlocked());
    await this.db.put('kv', { v: 1, last: this.lastUse } satisfies ResumeRecord, RESUME_KEY).catch(() => undefined);
  }

  /** The app was used at `at`: a reload before `at` + the lock time opens unlocked. */
  async noteUse(at: number) {
    if (!this.lock || this.phase === 'locked' || at <= this.lastUse) return;
    this.lastUse = at;
    if (this.lock.wrapPasskey) return;
    const r = await this.db.get<ResumeRecord>('kv', RESUME_KEY).catch(() => undefined);
    if (r && at > r.last) await this.db.put('kv', { v: 1, last: at } satisfies ResumeRecord, RESUME_KEY).catch(() => undefined);
    else if (!r) await this.keepUnlocked();
  }

  private forgetUnlocked() {
    return this.db.del('kv', RESUME_KEY).catch(() => undefined);
  }

  /** `resumed`: opened again within the lock time, which still counts from the last use. */
  private async afterUnlock(resumed = false) {
    this.phase = 'loading';
    this.lockedNew = false;
    this.lockedKick?.();
    this.bump();
    try {
      // A lock change that was cut off (the tab closed): finish it first.
      if (this.lock?.removing) {
        await this.db.rewriteAll(undefined);
        await this.db.del('kv', LOCK_KEY);
        this.lock = undefined;
      } else if (this.lock?.rewriting) {
        const { rewriting: _, ...done } = this.lock;
        await this.db.rewriteAll(this.db.currentKey);
        await this.db.put('kv', done, LOCK_KEY);
        this.lock = done;
      }
      if (!resumed) await this.keepUnlocked();
      await this.decidePhase();
    } catch (e) {
      this.phase = 'error';
      this.error = describeError(e);
    }
    this.bump();
  }

  /** Lock with a new passkey. If it can, it also encrypts this browser's data. Returns whether it does. */
  async setPasskeyLock(): Promise<boolean> {
    if (!this.passkeysAvailable) throw new Error('This browser can’t use passkeys.');
    const salt = await passkeySalt(this.auth.id);
    const made = await this.passkeys.create({ rpId: this.rpId, userId: new TextEncoder().encode(`github:${this.auth.id}`), name: this.login, salt });
    let secret = made.secret;
    // Some passkeys give their secret only when used, not when made: use it once now.
    if (!secret) secret = (await this.passkeys.get({ rpId: this.rpId, credentialIds: [made.credentialId], salt })).secret;
    const next: LockConfig = { v: 1, kind: 'passkey', credentialId: made.credentialId };
    if (!secret) {
      await this.replaceLock(next, undefined);
      return false;
    }
    const dk = await newDataKey();
    try {
      next.wrapPasskey = await wrapDataKey(await passkeyKey(secret), dk.raw);
      const sync = await this.device.keystore.get(PERSONAL_KEY_SLOT);
      if (sync) next.wrapCode = await wrapDataKey(await codeKey(sync), dk.raw);
    } finally {
      dk.raw.fill(0);
      secret.fill(0);
    }
    await this.replaceLock(next, dk.key);
    return true;
  }

  async setPinLock(pin: string) {
    if (!validPin(pin)) throw new Error('Use 4 to 12 digits.');
    const pinSalt = crypto.getRandomValues(new Uint8Array(16));
    await this.replaceLock({ v: 1, kind: 'pin', pinSalt, pinHash: await hashPin(pin, pinSalt) }, undefined);
  }

  removeLock() {
    return this.replaceLock(undefined, undefined);
  }

  /**
   * Put `next` in place of the current lock. Encrypted data is decrypted first, then encrypted
   * with `key` if there is one. Each step is marked in the stored lock, so a tab closed in the
   * middle finishes it on the next unlock.
   */
  private replaceLock(next: LockConfig | undefined, key: CryptoKey | undefined) {
    return this.activities.run(next ? 'Turning on the lock' : 'Turning off the lock', [], async () => {
      const cur = this.lock;
      // A new passkey or PIN keeps the lock time picked before.
      if (next && next.idleMs === undefined && cur?.idleMs !== undefined) next = { ...next, idleMs: cur.idleMs };
      if (cur?.wrapPasskey && this.db.encrypting) {
        await this.db.put('kv', { ...cur, removing: true }, LOCK_KEY);
        await this.db.rewriteAll(undefined);
      }
      if (!next) {
        await this.db.del('kv', LOCK_KEY);
        await this.forgetUnlocked();
        this.lock = undefined;
      } else if (key) {
        await this.db.put('kv', { ...next, rewriting: true }, LOCK_KEY);
        await this.db.rewriteAll(key);
        await this.db.put('kv', next, LOCK_KEY);
        this.lock = next;
      } else {
        await this.db.put('kv', next, LOCK_KEY);
        this.lock = next;
      }
      // Turned on (or changed) while open: it stays open over a reload, as after an unlock.
      if (next) await this.keepUnlocked();
      this.bump();
    });
  }

  /** How long the app may sit unused before it locks itself (0: never). */
  get lockIdleMs(): number {
    return this.lock?.idleMs ?? IDLE_LOCK_MS;
  }
  async setLockIdle(ms: number) {
    if (!this.lock) return;
    const next = { ...this.lock, idleMs: ms };
    await this.db.put('kv', next, LOCK_KEY);
    this.lock = next;
    this.bump();
  }

  /** On while the idle lock runs: nothing syncs or shows, and the page reloads to the lock screen. */
  idleLocking = false;

  /**
   * Unused for the lock time (counted from `last` or the last use this session knows of): lock now
   * and return true. Called first when the tab is shown again, so the lock comes before any chat
   * shows or syncs (a phone freezes the timers of a page in the background, so the regular check
   * only runs once it is back).
   */
  lockIfIdle(last = this.lastUse): boolean {
    if (this.idleLocking) return true;
    const idle = this.lockIdleMs;
    if (!this.lock || this.phase !== 'ready' || idle <= 0 || Date.now() - Math.max(last, this.lastUse) < idle) return false;
    this.idleLocking = true;
    // Hidden at once, before the next paint; the screen redraws after.
    globalThis.document?.documentElement?.classList.add('locking');
    this.bump();
    void this.lockNow().then(() => globalThis.location?.reload?.());
    return true;
  }

  /** Lock now: stop all work and drop the keys. The caller reloads the page, which opens locked. */
  async lockNow(): Promise<boolean> {
    if (!this.lock) return false;
    // First, so a reload opens locked even if what follows is cut short.
    await this.forgetUnlocked();
    await this.saveQuiet().catch(() => undefined);
    // Best effort, and never holds the lock up for long.
    await Promise.race([Promise.resolve().then(() => this.onLocking?.()).catch(() => undefined), new Promise((r) => setTimeout(r, 1_000))]);
    await this.handOver();
    return true;
  }

  // ---- identity ----

  private async recoveryKey(bytes: Uint8Array) {
    return hkdfAesKey(bytes, ROOT_BACKUP_INFO, ['encrypt', 'decrypt']);
  }

  /** Make a new identity. Returns the recovery code to show once. */
  createIdentity(onStart?: (a: Activity) => void): Promise<string> {
    return this.activities.run('Creating your identity', ['Making your keys', 'Saving your encrypted backup', 'Publishing your identity'], (t) => this.createIdentityNow(t), { onStart });
  }

  private async createIdentityNow(t: Tracker): Promise<string> {
    const root = createRootKey();
    try {
      const code = await generateRecoveryCode();
      // Back up first, so there is never a published identity without a way back in.
      t.step('Saving your encrypted backup');
      await backupRootKey(this.provider.vault, await this.recoveryKey(code.bytes), this.address, root);
      const id = await createDeviceIdentity(this.device, root, this.address, newDeviceId());
      await this.saveSyncKey(root);
      t.step('Publishing your identity');
      try {
        await new DirectoryWriter(this.provider.directory, this.address).publish(root, id.cert, { name: this.login });
      } catch (e) {
        await this.device.keystore.delete('chat/device-identity');
        throw e;
      }
      this.identity = id;
      return code.grouped;
    } finally {
      wipeRoot(root);
    }
  }

  async finishSetup() {
    await this.openChat();
    this.bump();
  }

  private async unlockRoot(codeText: string): Promise<RootKey> {
    const code = await parseRecoveryCode(codeText);
    let root: RootKey | undefined;
    try {
      root = await restoreRootKey(this.provider.vault, await this.recoveryKey(code.bytes), this.address);
    } catch {
      throw new Error('That recovery code does not open your backup.');
    }
    if (!root) throw new Error('No backup was found for this account.');
    await this.checkRoot(root);
    return root;
  }

  /** A restored key must be the one the account publishes. */
  private async checkRoot(root: RootKey) {
    const dir = await verifyDirectory(await this.provider.directory.read(this.address));
    if (dir && dir.fingerprint !== fingerprint(root.publicKey)) {
      wipeRoot(root);
      throw new Error('The backup does not match your published identity.');
    }
  }

  private async saveSyncKey(root: RootKey) {
    const raw = await hkdfBytes(root.secretKey, PERSONAL_KEY_INFO);
    await this.device.keystore.put(PERSONAL_KEY_SLOT, raw);
    raw.fill(0);
  }

  /** Browsers set up before sync existed: the recovery code unlocks the key once. */
  async enableSync(codeText: string) {
    await this.activities.run('Turning on sync', ['Opening your backup', 'Syncing with your other browsers'], async (t) => {
      const root = await this.unlockRoot(codeText);
      try {
        await this.saveSyncKey(root);
      } finally {
        wipeRoot(root);
      }
      t.step('Syncing with your other browsers');
      await this.startSync();
      this.bump();
    }, { background: true });
  }

  /** On as soon as this browser has the key, even while the first sync is still reading. */
  get syncOn() {
    return this.hasSyncKey || !!this.personal;
  }

  /** Add this browser as a new device of an existing identity. */
  restoreIdentity(codeText: string, onStart?: (a: Activity) => void) {
    return this.activities.run('Adding this browser', ['Opening your backup', 'Adding this browser to your identity'], (t) => this.restoreNow(codeText, t), { onStart });
  }

  /** Add this browser with a passkey that holds a copy of the key (see addPasskeyBackup). */
  restoreWithPasskey(onStart?: (a: Activity) => void) {
    return this.activities.run('Adding this browser', ['Opening your backup', 'Adding this browser to your identity'], (t) => this.restoreNow(() => this.rootFromPasskey(), t), { onStart });
  }

  /** The root key from its passkey copy in the vault: any passkey of this account on this site may hold it. */
  private async rootFromPasskey(): Promise<RootKey> {
    if (!this.passkeysAvailable) throw new Error('This browser can’t use passkeys. Use your recovery code.');
    const got = await this.passkeys.get({ rpId: this.rpId, credentialIds: [], salt: await passkeySalt(this.auth.id) });
    if (!got.secret) throw new Error('This passkey can’t hold your key here. Use your recovery code.');
    let root: RootKey | undefined;
    try {
      root = await restoreRootKey(this.provider.vault, await rootPasskeyKey(got.secret), this.address, ROOT_PASSKEY_ITEM);
    } catch {
      throw new Error('That passkey doesn’t open your backup. Try another one, or your recovery code.');
    } finally {
      got.secret.fill(0);
    }
    if (!root) throw new Error('Your key isn’t saved with a passkey yet. Use your recovery code.');
    await this.checkRoot(root);
    return root;
  }

  /**
   * Save a copy of the key that a passkey opens, so a new browser needs only the passkey. Uses the
   * lock's passkey when there is one, else makes one. The recovery code (or the key itself, right
   * after it was made) opens the key once for this.
   */
  async addPasskeyBackup(codeText: string) {
    await this.activities.run('Saving your key with a passkey', ['Opening your backup', 'Saving the passkey copy'], async (t) => {
      const root = await this.unlockRoot(codeText);
      try {
        const salt = await passkeySalt(this.auth.id);
        let secret: Uint8Array | undefined;
        if (this.lock?.kind === 'passkey' && this.lock.credentialId) {
          secret = (await this.passkeys.get({ rpId: this.rpId, credentialIds: [this.lock.credentialId], salt })).secret;
        } else {
          if (!this.passkeysAvailable) throw new Error('This browser can’t use passkeys.');
          const made = await this.passkeys.create({ rpId: this.rpId, userId: new TextEncoder().encode(`github:${this.auth.id}`), name: this.login, salt });
          secret = made.secret ?? (await this.passkeys.get({ rpId: this.rpId, credentialIds: [made.credentialId], salt })).secret;
        }
        if (!secret) throw new Error('This passkey can’t hold your key. Keep your recovery code.');
        t.step('Saving the passkey copy');
        try {
          await backupRootKey(this.provider.vault, await rootPasskeyKey(secret), this.address, root, ROOT_PASSKEY_ITEM);
        } finally {
          secret.fill(0);
        }
        this.passkeyBackup = true;
        this.bump();
      } finally {
        wipeRoot(root);
      }
    });
  }

  /** The key is saved with a passkey too (undefined: not checked yet). */
  passkeyBackup?: boolean;
  async checkPasskeyBackup() {
    this.passkeyBackup = !!(await this.provider.vault.get(ROOT_PASSKEY_ITEM));
    this.bump();
  }

  private async restoreNow(getRoot: string | (() => Promise<RootKey>), t: Tracker) {
    const root = typeof getRoot === 'string' ? await this.unlockRoot(getRoot) : await getRoot();
    t.step('Adding this browser to your identity');
    try {
      const id = await createDeviceIdentity(this.device, root, this.address, newDeviceId());
      await this.saveSyncKey(root);
      try {
        await new DirectoryWriter(this.provider.directory, this.address).addDevice(root, id.cert);
      } catch (e) {
        await this.device.keystore.delete('chat/device-identity');
        throw e;
      }
      this.identity = id;
    } finally {
      wipeRoot(root);
    }
    await this.openChat();
    this.bump();
  }

  async myDevices(): Promise<{ cert: DeviceCertificate; current: boolean }[]> {
    const dir = await verifyDirectory(await this.provider.directory.read(this.address));
    if (!dir) return [];
    return [...dir.devices.values()]
      .sort((a, b) => a.issuedAt - b.issuedAt)
      .map((cert) => ({ cert, current: !!this.identity && cert.deviceId === this.identity.deviceId }));
  }

  async revokeDevice(devicePublic: string, codeText: string) {
    await this.activities.run('Removing a browser', ['Opening your backup', 'Publishing the removal'], async (t) => {
      const root = await this.unlockRoot(codeText);
      t.step('Publishing the removal');
      try {
        await new DirectoryWriter(this.provider.directory, this.address).revokeDevice(root, devicePublic);
      } finally {
        wipeRoot(root);
      }
    }, { anyCall: true });
  }

  /**
   * Reset the encryption key (the recovery code is lost): the GitHub account stays, the key is
   * new. Leaves other people's chat repos (old chats leave this account's list; people invite the
   * new key back), deletes the public identity and the home repo, and clears this browser. The new
   * identity's app then deletes the chats only the old key ran (see afterReset).
   */
  async resetIdentity() {
    this.stop();
    const spaces = await this.provider.channel.listSpaces().catch(() => [] as string[]);
    for (const space of spaces) {
      if (this.isOwner({ space })) continue;
      await this.ghFetch(`${CONFIG.api}/repos/${space}/collaborators/${encodeURIComponent(this.login)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    try {
      localStorage.setItem(`${RESET_FLAG}:${this.login}`, String(Date.now()));
    } catch {
      /* without it, old chats this account owns show up to catch up on, and fail */
    }
    for (const name of [CONFIG.directoryRepo, this.homeRepo]) {
      const r = await this.ghFetch(`${CONFIG.api}/repos/${this.login}/${name}`, { method: 'DELETE', headers: { Accept: 'application/vnd.github+json' } });
      if (![204, 404].includes(r.status)) throw new Error(`Could not delete ${name} (${r.status})`);
    }
    this.db.close();
    await Db.delete(this.db.name, this.env.indexedDB);
  }

  /**
   * After a key reset, on the new identity's first open: chats only the old key ran end for their
   * members (each app sees every admin reset), so their repos go, like Close chat. Other repos this
   * account owns stay (another admin runs them) but aren't offered to the new key. Once.
   */
  private async afterReset() {
    let flag: string | null = null;
    try {
      flag = localStorage.getItem(`${RESET_FLAG}:${this.login}`);
    } catch {
      return;
    }
    if (!flag || !this.identity) return;
    const dead = await spacesRunByLostKeys(this.provider, this.address, this.identity.fingerprint);
    for (const space of dead) {
      const r = await this.ghFetch(`${CONFIG.api}/repos/${space}`, { method: 'DELETE', headers: { Accept: 'application/vnd.github+json' } });
      if (r.status !== 204 && r.status !== 404) throw new Error(`Could not delete ${space} (${r.status})`);
    }
    const known = new Set([...(this.chat?.groups.values() ?? [])].map((g) => g.space));
    for (const space of await this.provider.channel.listSpaces()) {
      if (dead.includes(space) || known.has(space) || !this.isOwner({ space })) continue;
      this.declined.add(space);
      await this.db.put('kv', Date.now(), `declined:${space}`);
      await this.syncDeclined(space).catch(() => undefined);
    }
    try {
      localStorage.removeItem(`${RESET_FLAG}:${this.login}`);
    } catch {
      /* tried again next time: harmless */
    }
  }

  private lastOwnCheck = 0;
  /** When a read of our own directory first showed another key (checkOwnKey confirms it). */
  private ownKeyMismatch?: number;
  /**
   * This account's key was reset on another browser: its published key is not this browser's.
   * This browser's key can never be used again, so it stops and says so. A missing directory
   * (the reset is under way) is not a verdict.
   */
  private async checkOwnKey() {
    const every = this.ownKeyMismatch !== undefined ? OWN_KEY_CONFIRM_MS : DIRECTORY_RECHECK_MS;
    if (Date.now() - this.lastOwnCheck < every || !this.identity) return;
    this.lastOwnCheck = Date.now();
    const dir = await verifyDirectory(await this.provider.directory.read(this.address)).catch(() => undefined);
    if (!dir) return;
    if (dir.fingerprint === this.identity.fingerprint) {
      this.ownKeyMismatch = undefined;
      return;
    }
    // Once is not enough: right after a reset here (the public repo deleted and made again),
    // GitHub can still serve the old directory for a moment. Stop only if a later read agrees.
    if (this.ownKeyMismatch === undefined) {
      this.ownKeyMismatch = Date.now();
      return;
    }
    if (this.stopped) return;
    this.stop();
    this.phase = 'reset-elsewhere';
    this.bump();
  }

  async forgetBrowser() {
    this.stop();
    this.db.close();
    await Db.delete(this.db.name, this.env.indexedDB);
  }

  // ---- chats ----

  private async openChat() {
    // Reopened after a stop (the install came back): the old chat's work must be over first, or
    // its groups and the new ones would both use the same keys.
    if (this.quiescing) await this.quiescing;
    this.quiescing = undefined;
    if (this.gate.isFenced) return;
    this.stopped = false;
    this.chat = await Chat.open({
      provider: this.provider,
      device: this.device,
      identity: this.identity!,
      registry: this.registry,
      // The app keeps its own history backup (see histBucket), with deletes and edits; keyhold's recorder stays off.
      features: resolveFeatures(this.provider, { historyBackup: false, preKeys: true }),
      onMessage: (g, m) => this.onMessage(g, m),
      // A chat on screen is synced every few seconds: a send right after one goes straight out
      // (one request instead of three in a row; keyhold re-sends what turns out to be late).
      sendFreshMs: SEND_FRESH_MS,
      // Members' directories are read again this often: how soon a key reset is noticed.
      directoryMaxAgeMs: DIRECTORY_RECHECK_MS,
      // Read the clock on each call (keyhold's default keeps the function it found at load).
      now: () => Date.now(),
    });
    for (const k of await this.db.keys('kv', 'chat:')) {
      const r = await this.db.get<ChatRecord>('kv', k);
      if (r) this.records.set(r.groupId, r);
    }
    await this.repairPreviews();
    for (const g of this.chat.groups.values()) {
      this.fill(g);
      await this.restoreUnsent(g);
    }
    for (const k of await this.db.keys('kv', 'declined:')) this.declined.add(k.slice('declined:'.length));
    for (const k of await this.db.keys('kv', 'block:')) this.blocked.add(k.slice('block:'.length));
    for (const k of await this.db.keys('kv', 'mute:')) {
      const m = await this.db.get<MuteRecord>('kv', k);
      if (m) this.mutes.set(k.slice('mute:'.length), m);
    }
    // In-memory counts: a reload keeps the blue "@" of a muted chat from what is stored.
    for (const k of this.mutes.keys()) await this.recountMentions(k);
    for (const [k, v] of Object.entries((await this.db.get<Record<string, { on: boolean; at: number }>>('kv', PINNED_CHATS_KEY)) ?? {})) this.pinnedChats.set(k, v);
    await this.restoreAccepted();
    await this.afterReset().catch((e) => (this.lastPollError = describeError(e)));
    this.hasSyncKey = !!(await this.device.keystore.get(PERSONAL_KEY_SLOT));
    // The chat list and messages are already in this browser: show them now, and read what other
    // browsers changed in the background (the sync step waits for this before its own sync work).
    this.syncStarting = this.startSync()
      .catch((e) => (this.syncError = describeError(e)))
      .then(() => {
        // Just read (or failed, and the step retries on its own timer): the first step needn't read it again.
        if (this.personal && this.syncSetUp) this.lastPull = this.lastFullPull = Date.now();
        this.syncReady = true;
        this.bump();
      });
    if (this.verifyInstall) {
      this.verifyInstall = false;
      void this.checkInstallStill();
    }
    this.phase = 'ready';
    if (!CONFIG.mock) {
      this.inbox = new InboxSocket(CONFIG.worker, currentToken, () => {
        // Something arrived (or the socket went up or down): look at the inbox on the next tick.
        this.lastInvites = 0;
        this.lastClosures = 0;
        this.kick?.();
      });
      this.inbox.start();
    }
    // Test hooks, mock build only: run a sync step now, and read state when a check fails.
    if (CONFIG.mock) {
      (window as { __chat?: object }).__chat = {
        syncNow: () => this.syncNow(),
        debug: () => ({
          invites: this.pendingInvites(),
          groups: Object.fromEntries(this.groupErrors),
          members: Object.fromEntries([...(this.chat?.groups.values() ?? [])].map((g) => [g.id, g.members().map((m) => `${m.address}${m.pending ? ' (added)' : ''}`)])),
          pollError: this.lastPollError,
          syncError: this.syncError,
        }),
      };
    }
    globalThis.addEventListener?.('online', this.onWake);
    document.addEventListener('visibilitychange', this.onWake);
    this.looping = this.loop();
  }

  /**
   * Back online, or the tab shown again (often after the computer slept): check everything now, so
   * a problem from while it was away clears in seconds instead of waiting out the slow timers.
   */
  private onWake = () => {
    if (this.stopped || !this.chat || document.visibilityState === 'hidden') return;
    // Away longer than the lock time: lock first, sync after the unlock.
    if (this.lockIfIdle()) return;
    // Shown again (often after the phone was away a while): catching up until a full step ends.
    this.wokeAt = Date.now();
    if (!this.catchingUp) {
      this.catchingUp = true;
      this.bump();
    }
    this.lastInvites = 0;
    this.lastClosures = 0;
    this.lastPull = 0;
    this.lastCheck.clear();
    for (const g of this.chat.groups.keys()) if (this.groupErrors.has(g)) this.lastFullSync.delete(g);
    for (const l of this.lost.values()) l.next = 0;
    this.kick?.();
    this.openKick?.();
  };

  /** Opened from the stored install check: make sure the install is still there. */
  private async checkInstallStill() {
    let ok: boolean;
    try {
      ok = await this.isInstalled();
    } catch {
      return; // offline or GitHub hiccup: keep going, the next load checks again
    }
    if (this.stopped) return;
    if (ok) {
      await this.db.put('kv', { homeRepo: this.homeRepo }, INSTALL_KEY);
      return;
    }
    await this.db.del('kv', INSTALL_KEY);
    this.stop();
    this.phase = 'install';
    this.bump();
  }

  record(groupId: string): ChatRecord {
    let r = this.records.get(groupId);
    if (!r) {
      r = { groupId, invited: [], createdAt: Date.now(), lastTs: Date.now(), unread: 0 };
      this.records.set(groupId, r);
      void this.saveRecord(r);
    }
    return r;
  }
  /** Rows saved before deletes and edits updated the preview may still hold a deleted message's text: redo them from the stored messages. */
  private async repairPreviews() {
    if (await this.db.get('kv', 'previews:v2')) return;
    for (const r of this.records.values()) {
      if (r.lastText === undefined || r.purged) continue;
      const last = await this.db.lastMessage<MsgRecord>(r.groupId, (m) => m.kind !== 'system');
      if (!last) continue;
      const text = previewText(last);
      if (text !== r.lastText) {
        r.lastText = text;
        await this.db.put('kv', r, `chat:${r.groupId}`);
      }
    }
    await this.db.put('kv', true, 'previews:v2');
  }
  private saveRecord(r: ChatRecord) {
    this.push(r);
    return this.db.put('kv', r, `chat:${r.groupId}`);
  }

  // ---- sync across this account's browsers (personal store in the home repo) ----

  /** Open the synced store once: two calls at once share one opening (a second would replace the first's queue). */
  private startSync(): Promise<void> {
    if (this.personal && this.syncSetUp) return Promise.resolve();
    return (this.syncOpen ??= this.startSyncNow().finally(() => (this.syncOpen = undefined)));
  }

  private async startSyncNow() {
    const raw = await this.device.keystore.get(PERSONAL_KEY_SLOT);
    if (!raw) return;
    this.hasSyncKey = true;
    const key = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
    // What this browser already wrote, so a reload doesn't write it all again.
    const sent = await this.db.get<Record<string, string>>('kv', PUSHED_KEY);
    if (sent) {
      for (const [k, v] of Object.entries(sent)) {
        if (!this.pushed.has(k)) this.pushed.set(k, v);
        if (!this.saved.has(k)) this.saved.set(k, v);
      }
    }
    // With a copy of each record in this browser: GitHub can't roll one back or delete it
    // unnoticed (the trusted keys of contacts above all); what this browser knew is written back.
    // Opened once; if a step below fails (a network blip), the next try picks up from here.
    this.personal ??= await PersonalData.open(this.provider.personal, key, this.identity!.deviceId, Date.now, { local: this.device.keystore });
    // Read first: a chat this browser joins meanwhile must not go up before its synced record is
    // here (it would only know "now"). Then everything this browser knows goes up once (only what
    // changed since it last did).
    await this.pull();
    this.pulledOnce = true;
    for (const r of this.records.values()) this.push(r);
    for (const a of this.blocked) await this.syncBlock(a, true);
    for (const sp of this.declined) await this.syncDeclined(sp);
    for (const k of this.mutes.keys()) await this.syncMute(k);
    for (const k of this.pinnedChats.keys()) await this.syncPinChat(k);
    // Keys this browser pinned go up (after the pull, so a different synced key is a conflict, not overwritten).
    this.contacts.personal = this.personal;
    await this.contacts.migrate();
    await this.fillBackup();
    await this.flushPersonal();
    this.syncSetUp = true;
  }

  /**
   * Every start-up step of the synced store has run. Until then nothing of this browser goes up
   * (push waits for the first read), so a failed step is tried again (syncPersonal).
   */
  private syncSetUp = false;

  /**
   * Queue a change for the synced store. `snap` is remembered as written only once the change is
   * in the queue and a flush has written it, so a tab closed in between sends it again on reload.
   */
  private queueSet(k: string, snap: string, run: (p: PersonalData) => Promise<void>): Promise<void> {
    const p = this.personal!;
    this.pushed.set(k, snap);
    const job: Promise<void> = run(p).then(
      () => void this.queuedSnaps.set(k, snap),
      () => {
        if (this.pushed.get(k) === snap) this.pushed.delete(k); // try again next time
      },
    ).finally(() => this.inflight.delete(job));
    this.inflight.add(job);
    return job;
  }

  /** Write queued changes, then remember what has been written. */
  private async flushPersonal() {
    const p = this.personal;
    if (!p) return;
    await this.drainHistory();
    // Changes still on their way into the queue go in this flush.
    while (this.inflight.size) await Promise.all([...this.inflight]);
    const batch = new Map(this.queuedSnaps);
    this.queuedSnaps.clear();
    try {
      await p.flush();
    } catch (e) {
      for (const [k, v] of batch) if (!this.queuedSnaps.has(k)) this.queuedSnaps.set(k, v);
      throw e;
    }
    if (!batch.size && this.saved.size) return;
    for (const [k, v] of batch) this.saved.set(k, v);
    await this.db.put('kv', Object.fromEntries(this.saved), PUSHED_KEY);
  }

  private async syncBlock(address: string, blocked: boolean) {
    const mark = blocked ? 'on' : 'off';
    if (!this.personal || this.pushed.get(`b/${address}`) === mark) return;
    await this.queueSet(`b/${address}`, mark, (p) => p.set('blocks', address, { blocked: blocked || undefined }));
  }

  private async syncMute(key: string) {
    const m = this.mutes.get(key);
    if (!this.personal || !m) return;
    const snap = `mute:${m.at}`;
    if (this.pushed.get(`m/${key}`) === snap) return;
    await this.queueSet(`m/${key}`, snap, async (p) => {
      const cur = await p.get<{ at?: number }>('settings', `mute:${key}`, false);
      if (typeof cur?.at === 'number' && cur.at >= m.at) return;
      await p.set('settings', `mute:${key}`, { on: m.on, until: m.until, mentions: m.mentions, at: m.at });
    });
  }

  // ---- mute ----

  /** The chat's mute if it holds now (not off, not run out). */
  muteOf(key: string): Mute | undefined {
    const m = this.mutes.get(key);
    if (!m?.on || (m.until && m.until <= Date.now())) return undefined;
    return { until: m.until, mentions: m.mentions };
  }

  /** Mute a chat (on all this account's browsers), or unmute it with undefined. */
  async setMute(key: string, mute: Mute | undefined) {
    const was = this.mutes.get(key);
    const m: MuteRecord = { on: !!mute, until: mute?.until ?? 0, mentions: mute?.mentions ?? false, at: Math.max(Date.now(), (was?.at ?? 0) + 1) };
    await this.applyMute(key, m);
    await this.syncMute(key); // the sync step writes it
  }

  private async applyMute(key: string, m: MuteRecord) {
    this.mutes.set(key, m);
    await this.recountMentions(key);
    await this.db.put('kv', m, `mute:${key}`);
    await this.saveQuiet();
    this.bump();
  }

  /**
   * A muted chat that lets @mentions through: how many of its unread messages mention me, from
   * what this browser has stored (after a reload, or when the mute changes).
   */
  private async recountMentions(key: string) {
    this.mentioned.delete(key);
    if (!this.muteOf(key)?.mentions) return;
    let n = 0;
    for (const r of this.records.values()) {
      if (!r.unread || this.convoKey(r) !== key) continue;
      const theirs = (await this.messages(r.groupId)).filter((m) => !m.mine && m.kind !== 'system' && !m.deleted).sort((a, b) => b.ts - a.ts).slice(0, r.unread);
      n += theirs.filter((m) => mentionsLogin(m.kind === 'text' ? m.body ?? '' : previewText(m), this.login)).length;
    }
    if (n) this.mentioned.set(key, n);
  }

  /** What saveQuiet last wrote, so a sync step that changed nothing doesn't write it again. */
  private quietSaved?: string;
  private quietHashes = new Map<string, string>();

  /**
   * The lock screen's list of muted repos (as hashes), from the mutes and the rooms they cover.
   * Kept up to date as rooms come and go (a DM moved to a new room stays quiet), since the app can
   * open locked without having locked first (a closed tab, a phone that dropped the page).
   */
  private async saveQuiet() {
    const quiet: Record<string, number> = {};
    for (const [key, m] of this.mutes) {
      if (!this.muteOf(key)) continue;
      for (const r of this.records.values()) {
        if (!r.space || this.convoKey(r) !== key) continue;
        let h = this.quietHashes.get(r.space);
        if (!h) this.quietHashes.set(r.space, (h = await quietHash(r.space)));
        quiet[h] = m.until;
      }
    }
    const j = JSON.stringify(quiet);
    if (j === this.quietSaved) return;
    await this.db.put('kv', quiet, QUIET_KEY);
    this.quietSaved = j;
  }

  private async syncPinChat(key: string) {
    const v = this.pinnedChats.get(key);
    const mark = v ? `${v.on}:${v.at}` : undefined;
    if (!this.personal || !v || this.pushed.get(`p/${key}`) === mark) return;
    await this.queueSet(`p/${key}`, mark!, (p) => p.set('settings', `pin:${key}`, { on: v.on, at: v.at }));
  }

  private async syncDeclined(space: string) {
    if (!this.personal || this.pushed.has(`d/${space}`)) return;
    await this.queueSet(`d/${space}`, 'on', (p) => p.set('settings', `declined:${space}`, { value: true }, { value: 'once' }));
  }

  /** Queue the synced fields of a chat, if they changed since last time. */
  private pulledOnce = false;
  private push(r: ChatRecord) {
    if (!this.personal || !this.pulledOnce) return;
    const fields: Record<string, unknown> = {
      space: r.space, kind: r.kind, peer: r.peer, name: r.lastName, createdAt: r.createdAt,
      ended: r.ended, endedLast: r.ended, clearedAt: r.clearedAt, clearedId: r.clearedId, peerLeft: r.peerLeft || undefined,
      purged: r.purged || undefined, purgedAt: r.purged ? r.purgedAt : undefined, rejoinedAt: r.rejoinedAt,
      // Also here, not only in the group: a browser of ours that missed the message (asleep, or on
      // an older app then) still gets it, without waiting for an admin to send it again.
      pic: r.kind === 'group' && r.avatar !== undefined ? { at: r.avatarAt ?? 1, v: r.avatar } : undefined, // 1: learnt before avatarAt existed
    };
    // A field never set stays out (older records have no endedLast; set-once fields can't be deleted).
    for (const k of Object.keys(fields)) if (fields[k] === undefined && k !== 'endedLast') delete fields[k];
    if (fields.endedLast === undefined && !r.rejoinedAt) delete fields.endedLast;
    const snap = JSON.stringify(fields);
    // The group's step goes along whenever the record is written anyway; it never causes a write of
    // its own (it moves with every key change, and each write is a commit in chat-home).
    if (r.head) fields.head = r.head;
    // What the synced store already says isn't written again: a new browser that just pulled the
    // chat list would otherwise rewrite every chat, one GitHub commit each.
    if (this.pushed.get(r.groupId) !== snap) {
      void this.queueSet(r.groupId, snap, async (p) => {
        const cur = await p.get('chats', r.groupId, false);
        // A picture older than the one stored (this browser missed a change) is not written back.
        const stored = cur?.pic as { at?: number } | undefined;
        if (fields.pic && typeof stored?.at === 'number' && stored.at >= (fields.pic as { at: number }).at) delete fields.pic;
        if (cur && Object.entries(fields).every(([k, v]) => k === 'head' || JSON.stringify(cur[k]) === JSON.stringify(v))) return;
        await p.set('chats', r.groupId, fields, CHAT_RULES);
      });
    }
    // Read up to here: other browsers clear their unread count.
    if (!r.unread) {
      const mark = `read:${r.lastTs}`;
      if (this.pushed.get(`r/${r.groupId}`) !== mark) {
        void this.queueSet(`r/${r.groupId}`, mark, async (p) => {
          const cur = await p.get<{ at?: number }>('readMarks', r.groupId, false);
          if (typeof cur?.at === 'number' && cur.at >= r.lastTs) return;
          await p.set('readMarks', r.groupId, { at: r.lastTs }, { at: 'max' });
        });
      }
    }
  }

  /** Apply what other browsers wrote. */
  private async pull() {
    if (!this.personal) return;
    // The chat list first: the history backup is larger and slower to apply, and a join finishing
    // meanwhile must find its chat's synced record (else it writes a fresh one back).
    const changes = await this.personal.changes();
    changes.sort((a, b) => Number(a.collection === 'history') - Number(b.collection === 'history'));
    for (const ch of changes) {
      const v = ch.value;
      if (ch.collection === 'chats') await this.applyChat(ch.key, v);
      else if (ch.collection === 'contacts') await this.contacts.applyRemote(ch.key, v);
      else if (ch.collection === 'history') await this.applyHistory(ch.key, v);
      else if (ch.collection === 'readMarks') {
        const r = this.records.get(ch.key);
        // Read up to there on some browser: only messages after it count as unread, here and later.
        if (r && typeof v.at === 'number' && v.at > (r.readTo ?? 0)) {
          r.readTo = v.at;
          r.unread = await this.countUnread(r);
          await this.saveRecord(r);
        }
      } else if (ch.collection === 'blocks') {
        this.pushed.set(`b/${ch.key}`, v.blocked ? 'on' : 'off');
        this.saved.set(`b/${ch.key}`, v.blocked ? 'on' : 'off');
        if (v.blocked) {
          if (!this.blocked.has(ch.key)) {
            this.blocked.add(ch.key);
            await this.db.put('kv', Date.now(), `block:${ch.key}`);
          }
        } else if (this.blocked.delete(ch.key)) await this.db.del('kv', `block:${ch.key}`);
      } else if (ch.collection === 'settings' && ch.key.startsWith('mute:')) {
        const key = ch.key.slice('mute:'.length);
        const at = typeof v.at === 'number' ? v.at : 0;
        if (at > (this.mutes.get(key)?.at ?? 0)) {
          this.pushed.set(`m/${key}`, `mute:${at}`);
          this.saved.set(`m/${key}`, `mute:${at}`);
          await this.applyMute(key, { on: !!v.on, until: typeof v.until === 'number' ? v.until : 0, mentions: !!v.mentions, at });
        }
      } else if (ch.collection === 'settings' && ch.key.startsWith('pin:') && typeof v.on === 'boolean' && typeof v.at === 'number') {
        // Pinned or unpinned on another browser: the newer change wins.
        const key = ch.key.slice('pin:'.length);
        const mark = `${v.on}:${v.at}`;
        this.pushed.set(`p/${key}`, mark);
        this.saved.set(`p/${key}`, mark);
        if (v.at >= (this.pinnedChats.get(key)?.at ?? 0)) {
          this.pinnedChats.set(key, { on: v.on, at: v.at });
          await this.db.put('kv', Object.fromEntries(this.pinnedChats), PINNED_CHATS_KEY);
        }
      } else if (ch.collection === 'settings' && ch.key.startsWith('declined:') && v.value) {
        const sp = ch.key.slice('declined:'.length);
        this.pushed.set(`d/${sp}`, 'on');
        this.saved.set(`d/${sp}`, 'on');
        if (!this.declined.has(sp)) {
          this.declined.add(sp);
          await this.db.put('kv', Date.now(), `declined:${sp}`);
        }
      }
    }
    this.bump();
  }

  private async applyChat(groupId: string, v: Record<string, unknown>) {
    let r = this.records.get(groupId);
    if (!r) {
      r = { groupId, invited: [], createdAt: (v.createdAt as number) ?? Date.now(), lastTs: (v.createdAt as number) ?? 0, unread: 0 };
      this.records.set(groupId, r);
    }
    for (const f of ['space', 'kind', 'peer'] as const) if (!r[f] && v[f]) (r as unknown as Record<string, unknown>)[f] = v[f];
    if (!r.lastName && typeof v.name === 'string') r.lastName = v.name;
    if (typeof v.createdAt === 'number' && v.createdAt < r.createdAt) r.createdAt = v.createdAt;
    const pic = v.pic as { at?: unknown; v?: unknown } | undefined;
    if (pic && typeof pic.at === 'number' && pic.at > (r.avatarAt ?? 0) && typeof pic.v === 'string' && (pic.v === '' || safeAvatar(pic.v))) {
      r.avatar = pic.v;
      r.avatarAt = pic.at;
    }
    if (v.peerLeft) r.peerLeft = true;
    const head = v.head as { i?: unknown; h?: unknown } | undefined;
    if (head && typeof head.i === 'number' && Number.isInteger(head.i) && typeof head.h === 'string' && head.i > (r.head?.i ?? -1)) r.head = { i: head.i, h: head.h };
    if (typeof v.clearedAt === 'number' && v.clearedAt > (r.clearedAt ?? 0)) await this.applyClear(r, v.clearedAt, typeof v.clearedId === 'string' ? v.clearedId : undefined, false);
    // Joined again on another browser: the end (and delete) before that no longer holds.
    if (typeof v.rejoinedAt === 'number' && v.rejoinedAt > (r.rejoinedAt ?? 0)) {
      r.rejoinedAt = v.rejoinedAt;
      if (r.ended && r.ended.at <= v.rejoinedAt) r.ended = undefined;
      if (r.purged && (r.purgedAt ?? 0) <= v.rejoinedAt) r.purged = undefined;
    }
    const ended = (v.endedLast ?? v.ended) as ChatRecord['ended'] | undefined;
    if (ended && !r.ended && ended.at > (r.rejoinedAt ?? 0)) {
      r.ended = ended;
      await this.chat!.groups.get(groupId)?.end();
    }
    const purgedAt = typeof v.purgedAt === 'number' ? v.purgedAt : 0;
    if (v.purged && !r.purged && (!r.rejoinedAt || purgedAt > r.rejoinedAt)) await this.purgeRoom(r, purgedAt || undefined);
    // Already in step with storage: don't echo it back.
    await this.db.put('kv', r, `chat:${r.groupId}`);
  }

  /**
   * Delete chat up to a message: `at` is its time, `id` the message. Here (`local`) that is the
   * newest message this browser had, so whatever arrives later was never seen and shows. Another
   * browser may not have fetched everything the deleting one had: there, what arrives up to `at`
   * is dropped until it reaches message `id`.
   */
  private async applyClear(r: ChatRecord, at: number, id: string | undefined, local: boolean) {
    const had = !local && id ? !!(await this.db.get('messages', [r.groupId, id])) : false;
    r.clearedAt = Math.max(r.clearedAt ?? 0, at);
    if (id) r.clearedId = id;
    // Remember what was deleted: keyhold delivers at least once, and a repeat (a fast send posted
    // again after the group changed) must not bring a deleted message back.
    const old = (await this.messages(r.groupId)).filter((m) => m.ts <= at && m.kind !== 'system');
    const ids = old.map((m) => m.id);
    void this.dropKept({ refs: old.flatMap((m) => (m.file ? [m.file.ref] : [])) });
    if (ids.length) {
      const gone = await this.clearedIds(r.groupId);
      for (const x of ids) gone.add(x);
      await this.db.put('kv', [...gone].slice(-CLEARED_IDS_KEPT), `cleared-ids:${r.groupId}`);
    }
    await this.db.deleteMessages(r.groupId, at);
    this.unbackup(r.groupId, (_, ts) => ts <= at);
    if (local || had) {
      r.dropTo = undefined;
      r.dropUntil = undefined;
    } else {
      // A delete from an older app names no message: drop by time, as it always did.
      r.dropTo = Math.max(r.dropTo ?? 0, at);
      r.dropUntil = id;
    }
    if (r.lastTs <= at) {
      r.lastText = undefined;
      r.unread = 0;
    }
  }

  private clearedCache = new Map<string, Set<string>>();
  /** Messages Delete chat removed from this room on this browser (the newest few thousand). */
  private async clearedIds(groupId: string): Promise<Set<string>> {
    let s = this.clearedCache.get(groupId);
    if (!s) {
      s = new Set((await this.db.get<string[]>('kv', `cleared-ids:${groupId}`)) ?? []);
      this.clearedCache.set(groupId, s);
    }
    return s;
  }

  /** An ended room deleted: drop what's left of it here and keep only a tombstone. */
  private async purgeRoom(r: ChatRecord, at = Date.now()) {
    r.purged = true;
    r.purgedAt = Math.max(r.purgedAt ?? 0, at);
    await this.db.deleteMessages(r.groupId);
    this.unbackup(r.groupId);
    void this.dropKept({ groupId: r.groupId });
    await this.chat!.purge(r.groupId);
    // If GitHub still lists the repo for a while, it must not come back as an invitation.
    if (r.space && !this.declined.has(r.space)) {
      this.declined.add(r.space);
      await this.db.put('kv', Date.now(), `declined:${r.space}`);
      await this.syncDeclined(r.space);
    }
  }

  /** Keep what a room needs for display after its group state is gone. */
  fill(g: Group): ChatRecord {
    const r = this.record(g.id);
    let changed = false;
    if (!r.space) { r.space = g.space; changed = true; }
    const kind = this.isDm(g) ? 'dm' : 'group';
    if (r.kind !== kind) { r.kind = kind; changed = true; }
    if (kind === 'dm') {
      const p = this.dmPeer(g);
      if (p && r.peer !== p) { r.peer = p; changed = true; }
    } else if (g.name && r.lastName !== g.name) { r.lastName = g.name; changed = true; }
    else if (!g.name && !r.lastName) {
      // A new member learns the name only from a message an admin sends once they see the join.
      // Until then, use the name from the invitation note.
      const noted = [...this.invites.values()].find((i) => i.space === g.space && i.details?.kind === 'group')?.details?.name;
      if (noted) { r.lastName = noted; changed = true; }
    }
    const cp = g.checkpoint();
    if (cp && cp.i > (r.head?.i ?? -1)) r.head = cp; // written with the record (see push)
    if (changed) void this.saveRecord(r);
    return r;
  }

  convoKey(r: ChatRecord) {
    return r.kind === 'dm' && r.peer ? `dm:${r.peer}` : r.groupId;
  }

  /** Is this room part of the conversation on screen? */
  private onScreen(groupId: string) {
    const r = this.records.get(groupId);
    return !!r && !!this.activeConvo && this.convoKey(r) === this.activeConvo;
  }

  conversations(): Convo[] {
    if (!this.chat) return [];
    for (const g of this.chat.groups.values()) this.fill(g);
    const by = new Map<string, ChatRecord[]>();
    for (const r of this.records.values()) {
      if (r.hidden || r.purged) continue;
      const g = this.chat.groups.get(r.groupId);
      if (!g && !r.ended) continue;
      const k = this.convoKey(r);
      by.set(k, [...(by.get(k) ?? []), r]);
    }
    const out: Convo[] = [];
    for (const [key, rooms] of by) out.push(this.makeConvo(key, rooms));
    // Pinned chats first, then by their newest message.
    return out.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastTs - a.lastTs);
  }

  convo(key: string): Convo | undefined {
    const direct = this.conversations().find((c) => c.key === key);
    if (direct) return direct;
    // An old link to one room of a DM.
    const r = this.records.get(key);
    return r ? this.conversations().find((c) => c.key === this.convoKey(r)) : undefined;
  }

  private makeConvo(key: string, rooms: ChatRecord[]): Convo {
    rooms.sort((a, b) => a.createdAt - b.createdAt);
    const groups = rooms.map((r) => this.chat!.groups.get(r.groupId)).filter((g): g is Group => !!g);
    const active = groups.filter((g) => g.active);
    const dm = rooms[0]!.kind === 'dm';
    // Two live rooms with the same person: the one owned by the lower GitHub user id wins (rule 2).
    const live = active.length > 1 ? this.winner(active) : active[0];
    const current = live ?? groups[groups.length - 1];
    const last = rooms.reduce((a, b) => (b.lastTs >= a.lastTs ? b : a));
    const peer = dm ? rooms.find((r) => r.peer)?.peer : undefined;
    const name = [...rooms].reverse().find((r) => r.lastName)?.lastName;
    // The record first: it also learns pictures from this account's other browsers.
    const avatar = dm ? undefined : ([...rooms].reverse().find((r) => r.avatar !== undefined)?.avatar ?? current?.avatar);
    const unread = rooms.reduce((n, r) => n + r.unread, 0);
    if (!unread) this.mentioned.delete(key);
    const muted = this.muteOf(key);
    return {
      key, dm, peer, rooms, live, current,
      title: dm ? (peer ? loginFrom(peer) : 'Direct message') : current?.name || name || 'Untitled group',
      avatar: avatar || undefined,
      lastTs: last.lastTs,
      lastText: last.lastText,
      unread,
      unreachable: !live && this.isUnreachable(current),
      muted,
      mentions: (muted?.mentions && Math.min(this.mentioned.get(key) ?? 0, unread)) || undefined,
      pinned: this.pinnedChats.get(key)?.on || undefined,
    };
  }

  /**
   * Rule 2 tie-break, deterministic on every browser. A room both people are in beats one still
   * waiting for the other to join; then the lowest owner user id; then the lowest room id (the same
   * everywhere, unlike a creation time, which each browser records by itself).
   */
  private winner(rooms: Group[]): Group {
    const both = rooms.filter((g) => g.members().filter((m) => !m.pending).length > 1);
    if (both.length) rooms = both;
    const id = (g: Group) => this.knownUserId(g.space.split('/')[0]!);
    return [...rooms].sort((a, b) => {
      const ia = id(a), ib = id(b);
      if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })[0]!;
  }

  private knownIds = new Map<string, number>();
  private knownUserId(login: string) {
    const l = login.toLowerCase();
    if (!this.knownIds.has(l)) void this.userId(l);
    return this.knownIds.get(l);
  }

  /** A GitHub user's numeric id (stable across renames), cached in this browser. */
  userId(login: string): Promise<number | undefined> {
    const l = login.toLowerCase();
    let p = this.userIds.get(l);
    if (!p) {
      p = (async () => {
        const cached = await this.db.get<number>('kv', `uid:${l}`);
        if (cached) return cached;
        const r = await this.ghJson<{ id: number }>(`/users/${encodeURIComponent(l)}`);
        if (r.status !== 200 || typeof r.data?.id !== 'number') return undefined;
        await this.db.put('kv', r.data.id, `uid:${l}`);
        return r.data.id;
      })().then((v) => {
        if (v !== undefined) {
          this.knownIds.set(l, v);
          this.bump();
        } else this.userIds.delete(l);
        return v;
      }, () => {
        this.userIds.delete(l);
        return undefined;
      });
      this.userIds.set(l, p);
    }
    return p;
  }

  group(id: string) {
    return this.chat?.groups.get(id);
  }

  /** Did this account start the room (own its repo)? Only the owner can close it. */
  isOwner(room: { space?: string }) {
    return room.space?.split('/')[0]?.toLowerCase() === this.login;
  }

  /**
   * GitHub refuses us this room for now (keyhold's accessLost): not ended, it may come back. The
   * flag is keyhold's own; a group out of the map, or ended here, is not "unreachable".
   */
  isUnreachable(g: Group | undefined): boolean {
    if (!g || g.active || this.chat?.groups.get(g.id) !== g || this.records.get(g.id)?.ended) return false;
    return (g as unknown as { meta?: { accessLost?: boolean } }).meta?.accessLost === true;
  }

  isDm(g: Group) {
    try {
      return g.policy.kind === 'dm';
    } catch {
      return false;
    }
  }

  /** The other person in a DM, even before they have joined. */
  dmPeer(g: Group): string | undefined {
    const other = g.members().find((m) => m.address !== this.address);
    if (other) return other.address;
    const inv = this.records.get(g.id)?.invited[0];
    if (inv) return inv;
    const owner = g.space.split('/')[0];
    if (owner && owner !== this.login) return toAddress(owner);
    return undefined;
  }

  title(g: Group): string {
    if (this.isDm(g)) {
      const p = this.dmPeer(g);
      return p ? loginFrom(p) : 'Direct message';
    }
    return g.name || this.records.get(g.id)?.lastName || 'Untitled group';
  }

  /** People invited who haven't joined yet (added with pre-keys, or only invited). */
  pending(g: Group): string[] {
    const members = g.members();
    const joined = new Set(members.filter((m) => !m.pending).map((m) => m.address));
    const added = members.filter((m) => m.pending).map((m) => m.address);
    const gone = new Set(this.notJoined(g));
    return [...new Set([...added, ...(this.records.get(g.id)?.invited ?? [])])].filter((a) => !joined.has(a) && !gone.has(a));
  }

  /** People whose invitation ended without them joining (declined, or it ran out): nothing waits for them. */
  notJoined(g: Group): string[] {
    const r = this.records.get(g.id);
    if (!r?.notJoined?.length) return [];
    const members = new Set(g.members().map((m) => m.address));
    return r.notJoined.filter((a) => !members.has(a));
  }

  private invitedChecked = new Map<string, number>();
  /**
   * In a chat this account runs: is someone it shows as invited still invited on GitHub? A
   * decline normally shows up as a change in the chat ("didn’t join"); this covers the cases
   * where it can't (they had no pre-key, or this browser wasn't in the chat yet). Asked when
   * the chat is opened, at most once a minute.
   */
  async checkInvited(g: Group) {
    const r = this.records.get(g.id);
    if (!r || !g.active || !this.isOwner(g) || this.isUnreachable(g)) return;
    const act = this.activities.forKey(this.convoKey(r));
    if (act && !act.ended) return; // an invitation is going out right now
    const members = new Set(g.members().map((m) => m.address));
    const waiting = r.invited.filter((a) => !members.has(a) && !r.notJoined?.includes(a));
    if (!waiting.length || Date.now() - (this.invitedChecked.get(g.id) ?? 0) < 60_000) return;
    this.invitedChecked.set(g.id, Date.now());
    const { active, pending } = await this.provider.channel.members(g.space);
    const there = new Set([...active, ...pending].map((a) => a.toLowerCase()));
    const gone = waiting.filter((a) => !there.has(a.toLowerCase()));
    if (!gone.length) return;
    r.notJoined = [...new Set([...(r.notJoined ?? []), ...gone])];
    await this.saveRecord(r);
    this.bump();
  }

  /** People in the chat who have joined (not just added while offline). */
  joinedMembers(g: Group) {
    return g.members().filter((m) => !m.pending);
  }

  async userExists(login: string): Promise<{ login: string } | undefined> {
    const r = await this.ghJson<{ login: string; type: string }>(`/users/${encodeURIComponent(login)}`);
    if (r.status === 404) return undefined;
    if (r.status !== 200) throw new Error(`Could not look up ${login} (${r.status})`);
    return { login: r.data!.login };
  }

  private userSearch = new Map<string, Promise<string[]>>();
  /**
   * GitHub accounts whose login starts with or contains `q` (users only, at most 6), for the
   * invite and new chat boxes. Answers are kept for this session: GitHub allows 30 searches a
   * minute. Rejects when GitHub doesn't answer or refuses (slow network, rate limit), so the box
   * can say so instead of looking like nobody matched.
   */
  searchUsers(q: string): Promise<string[]> {
    const key = q.trim().replace(/^@/, '').toLowerCase();
    if (key.length < 2 || !/^[a-z0-9-]+$/.test(key)) return Promise.resolve([]);
    let p = this.userSearch.get(key);
    if (!p) {
      p = this.ghJson<{ items?: { login: string; type: string }[] }>(`/search/users?q=${encodeURIComponent(`${key} in:login type:user`)}&per_page=6`)
        .then((r) => {
          if (r.status !== 200) throw new Error(`GitHub search answered ${r.status}`);
          return (r.data?.items ?? []).filter((u) => u.type === 'User').map((u) => u.login);
        });
      // A failed or empty search may work later.
      p.then((list) => { if (!list.length) this.userSearch.delete(key); }, () => this.userSearch.delete(key));
      this.userSearch.set(key, p);
    }
    return p;
  }

  private normLogin(input: string) {
    const l = input.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(l)) throw new Error(`"${input}" is not a GitHub username`);
    if (l === this.login) throw new Error('You cannot invite yourself');
    return l;
  }

  /** An invitation from this person that is waiting for Accept. */
  inviteFrom(input: string): PendingInvite | undefined {
    let a: string;
    try {
      a = toAddress(input.trim().replace(/^@/, '').toLowerCase());
    } catch {
      return undefined;
    }
    return this.pendingInvites().find((i) => i.from === a && i.status === 'invited');
  }

  /** The live DM with this person, if any (rule 1: one live room per conversation). */
  liveDm(address: string): Convo | undefined {
    return this.conversations().find((c) => c.dm && c.peer === address && c.live);
  }

  /** Open the chat with this person, or start one. Returns the conversation key. */
  async startDm(input: string, onStart?: (a: Activity) => void, afterReset = false): Promise<string> {
    const login = this.normLogin(input);
    const address = toAddress(login);
    if (this.blocked.has(address)) throw new Error(`You blocked ${login}. Unblock them in Account and devices first.`);
    let existing = this.liveDm(address);
    if (existing) {
      const key = await this.askAgain(existing, login);
      if (key) return key;
    }
    return this.activities.run(
      `Starting a chat with @${login}`,
      ['Checking for a chat you already have', `Finding @${login} on GitHub`, ...NEW_ROOM, `Inviting @${login}`],
      async (t) => {
        // Another of my devices may have started it already: join my own rooms first.
        await this.checkInvites(true);
        existing = this.liveDm(address);
        if (existing) {
          const key = await this.askAgain(existing, login);
          if (key) return key;
        }
        t.step(`Finding @${login} on GitHub`);
        await this.ensurePublished();
        if (!(await this.userExists(login))) throw new Error(`No GitHub user named ${login}`);
        // Rooms that are only unavailable get replaced now: their secrets can go.
        for (const c of this.conversations()) {
          if (c.dm && c.peer === address) for (const r of c.rooms) await this.chat!.groups.get(r.groupId)?.end();
        }
        const g = await this.chat!.createGroup('dm');
        t.space(g.space);
        const r = this.record(g.id);
        r.invited = [address];
        r.kind = 'dm';
        r.peer = address;
        r.space = g.space;
        await this.saveRecord(r);
        t.link(`/c/${encodeURIComponent(this.convoKey(r))}`);
        this.bump();
        t.step(`Inviting @${login}`);
        await g.invite(address, { note: this.inviteNote(g, afterReset) });
        await this.systemNote(g.id, `Invitation sent to @${login}. The chat opens for them when they accept in this app.`);
        this.bump();
        return this.convoKey(r);
      },
      { key: `dm:${address}`, onStart },
    );
  }

  /**
   * Opening a DM whose invitation they turned down (or that expired) asks them again: their app
   * took them out of the encryption when they declined, so nothing is waiting for them any more.
   */
  private async askAgain(c: Convo, login: string): Promise<string | undefined> {
    const g = c.live!;
    const address = toAddress(login);
    if (!this.isOwner(g)) {
      // Their room: they may have closed it a moment ago and this browser not synced since. Look
      // now, so a closed room is replaced by a new chat (undefined) instead of reopened.
      await this.syncGroup(g).catch(() => undefined);
      return this.liveDm(address)?.key;
    }
    if (!g.members().some((m) => m.address === address)) await this.invite(g, login);
    return c.key;
  }

  /**
   * Invite someone back after they reset their key: trust their new key (the person chose to,
   * with the reset notice in front of them), then invite it the normal way. A DM continues in the
   * same room when this account runs it, else in a new room of the same conversation. Returns the
   * conversation key.
   */
  async inviteBack(c: Convo, address: string, onStart?: (a: Activity) => void): Promise<string> {
    const login = loginFrom(address);
    await this.acceptKeyChange(address);
    const g = c.live;
    let key = c.key;
    if (g && (!c.dm || (this.isOwner(g) && g.policy.admins.includes(this.identity!.fingerprint)))) await this.invite(g, login, onStart, true);
    else if (c.dm) key = await this.startDm(login, onStart, true);
    else throw new Error('This group has ended.');
    for (const r of c.rooms) {
      if (!r.resets?.[address]) continue;
      delete r.resets[address];
      await this.saveRecord(r);
    }
    this.bump();
    return key;
  }

  /** People of this conversation who reset their key and haven't been invited back. */
  resetPeople(c: Convo): string[] {
    const out = new Set<string>();
    for (const r of c.rooms) for (const a of Object.keys(r.resets ?? {})) out.add(a);
    return [...out];
  }

  /** `avatar`: a picture from makeAvatar, sent encrypted with the name. */
  async createGroup(name: string, inputs: string[], onStart?: (a: Activity) => void, avatar?: string): Promise<{ group: Group; failed: string[] }> {
    const logins = [...new Set(inputs.filter((s) => s.trim()).map((s) => this.normLogin(s)))];
    const title = name.trim() || 'new group';
    return this.activities.run(
      `Creating ${title}`,
      [...(logins.length ? ['Checking usernames'] : []), ...NEW_ROOM, ...(logins.length ? [inviteLabel(logins)] : [])],
      async (t) => {
        // Side by side: each lookup is a GitHub round trip.
        const [exists] = await Promise.all([Promise.all(logins.map((l) => this.userExists(l))), logins.length ? this.ensurePublished() : undefined]);
        const missing = logins.find((_, i) => !exists[i]);
        if (missing) throw new Error(`No GitHub user named ${missing}`);
        const g = await this.chat!.createGroup('group', name.trim() || undefined, { avatar: safeAvatar(avatar) });
        t.space(g.space);
        t.link(`/c/${encodeURIComponent(g.id)}`);
        this.fill(g);
        this.bump();
        let failed: string[] = [];
        if (logins.length) {
          t.step(inviteLabel(logins));
          failed = await this.inviteNow(g, logins);
          if (failed.length) t.stepFailed(failed.join('; '));
        }
        return { group: g, failed };
      },
      { onStart },
    );
  }

  /** Invite people to a group that already exists, together in one commit. */
  async invite(g: Group, input: string | string[], onStart?: (a: Activity) => void, afterReset = false) {
    const logins = [...new Set((Array.isArray(input) ? input : [input]).filter((s) => s.trim()).map((s) => this.normLogin(s)))];
    if (!logins.length) return;
    const label = inviteLabel(logins);
    const one = logins.length === 1 ? `@${logins[0]}` : `${logins.length} people`;
    await this.activities.run(label, [`Finding ${one} on GitHub`, label], async (t) => {
      const [exists] = await Promise.all([Promise.all(logins.map((l) => this.userExists(l))), this.ensurePublished()]);
      const missing = logins.find((_, i) => !exists[i]);
      if (missing) throw new Error(`No GitHub user named ${missing}`);
      t.step(label);
      const failed = await this.inviteNow(g, logins, afterReset);
      if (failed.length) throw new Error(logins.length === 1 ? failed[0]!.replace(/^[^:]+: /, '') : failed.join('; '));
    }, { key: this.convoKey(this.record(g.id)), space: g.space, onStart });
  }

  private publishedAt = 0;
  /**
   * Invitees' apps accept a Welcome only from a device in the inviter's published directory, so
   * an invitation from a browser missing there (its identity unpublished, or this browser
   * removed) would never let them in. Fail here, where the person sees it. Checked every 10 min.
   */
  private async ensurePublished() {
    if (Date.now() - this.publishedAt < 10 * 60_000) return;
    const dir = await verifyDirectory(await this.provider.directory.read(this.address));
    const me = this.identity!;
    const listed = !!dir && dir.fingerprint === me.fingerprint && [...dir.devices.values()].some((c) => c.deviceId === me.deviceId && c.device === me.cert.device) && !dir.revoked.has(me.cert.device);
    if (!listed) {
      throw new Error(dir ? 'This browser was removed from your identity, so people you invite could not join. Set it up again from Account and devices.' : 'Your identity is not published on GitHub, so people you invite could not join. Reload the app to set it up again.');
    }
    this.publishedAt = Date.now();
  }

  /** What the invitee may read before accepting: kind, group name, how many are in it. */
  private inviteNote(g: Group, afterReset = false): Uint8Array {
    const dm = this.records.get(g.id)?.kind === 'dm';
    const details: InviteDetails = dm
      ? { kind: 'dm' }
      : { kind: 'group', name: g.name?.slice(0, 200) || undefined, people: new Set(this.joinedMembers(g).map((m) => m.address)).size };
    if (afterReset) details.afterReset = true;
    return new TextEncoder().encode(JSON.stringify(details));
  }

  /** Read the note sealed for this browser, if any. */
  private async openNote(inv: PendingInvite, n: { from: string; payload?: Uint8Array }) {
    try {
      const raw = await this.chat!.openInviteNote(n);
      if (!raw) return;
      const d = JSON.parse(new TextDecoder().decode(raw)) as Partial<InviteDetails>;
      if (d.kind !== 'dm' && d.kind !== 'group') return;
      inv.details = {
        kind: d.kind,
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 200) : undefined,
        people: typeof d.people === 'number' && d.people > 0 && d.people < 10_000 ? Math.floor(d.people) : undefined,
        ...(d.afterReset === true ? { afterReset: true } : {}),
      };
      this.bump();
    } catch {
      // Unreadable notes are ignored: the card falls back to "invited you".
    }
  }

  /** Invite these people together (one commit for all of them). Returns "login: why" for each that failed. */
  private async inviteNow(g: Group, logins: string[], afterReset = false): Promise<string[]> {
    const results = await g.inviteMany(logins.map(toAddress), { note: this.inviteNote(g, afterReset) });
    const r = this.record(g.id);
    const failed: string[] = [];
    for (const [i, res] of results.entries()) {
      const login = logins[i]!;
      if (res.error) {
        failed.push(`${login}: ${describeError(res.error)}`);
        continue;
      }
      if (!r.invited.includes(res.address)) r.invited.push(res.address);
      if (r.notJoined?.includes(res.address)) r.notJoined = r.notJoined.filter((a) => a !== res.address);
      await this.systemNote(g.id, `Invitation sent to @${login}.`);
    }
    await this.saveRecord(r);
    this.bump();
    return failed;
  }

  /**
   * What an admin should act on in this group: someone who split its keys (Remove), or a history
   * someone changed (Repair). Nothing for others: the app heals by itself, and they see a note.
   */
  forkProblem(g: Group): { kind: 'split'; who: { fingerprint: string; address: string } } | { kind: 'rewritten' } | undefined {
    if (!g.active || !g.policy.admins.includes(this.identity!.fingerprint)) return undefined;
    if (g.historyRewritten) return { kind: 'rewritten' };
    const s = g.splitters().find((m) => m.address !== this.address);
    return s ? { kind: 'split', who: { fingerprint: s.fingerprint, address: s.address } } : undefined;
  }

  /** Put back what someone changed in the group's history, from this browser's own copy. */
  async repairHistory(g: Group) {
    const r = this.record(g.id);
    await this.activities.run('Repairing the history', ['Putting the history back', 'Updating the chat'], async (t) => {
      await g.repairHistory();
      t.step('Updating the chat');
      await this.syncGroup(g);
    }, { key: this.convoKey(r), space: g.space });
  }

  /** `ban`: they split the group's keys; their devices are banned too, so they can't rejoin with them. */
  async removeMember(g: Group, fp: string, opts: { ban?: boolean } = {}) {
    const who = g.members().find((m) => m.fingerprint === fp);
    const name = who ? `@${loginFrom(who.address)}` : 'them';
    const r = this.record(g.id);
    await this.activities.run(`Removing ${name}`, [`Removing ${name} from the encryption`, 'Updating the chat'], async (t) => {
      if (opts.ban) await g.removeSplitter(fp);
      else await g.remove(fp);
      if (who) r.invited = r.invited.filter((a) => a !== who.address);
      await this.saveRecord(r);
      // Their access to the repo goes with the removal, so their app can't read it there: tell it
      // through the Worker, or it could only say the chat is unavailable.
      if (who && who.address !== this.address) {
        await this.ghFetch(`${CONFIG.worker}/closures`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: loginFrom(who.address), tag: await this.removalTag(g.id) }),
        }).catch(() => undefined);
      }
      t.step('Updating the chat');
      await this.syncGroup(g);
    }, { key: this.convoKey(r), space: g.space });
  }

  /** Tag for closure notices: the members' apps can match it, the Worker can't link it to a repo. */
  private async closureTag(groupId: string) {
    return toHex(await sha256(new TextEncoder().encode(`keyhold-chat-web/v1/closure:${groupId}`))).slice(0, 32);
  }

  /** Tag for "I declined" notices to a chat's owner, sent the same way as closure notices. */
  private async declineTag() {
    return toHex(await sha256(new TextEncoder().encode('keyhold-chat-web/v1/declined'))).slice(0, 32);
  }

  /** Decline notices already acted on (their deletion on the Worker may lag or fail). */
  private handledDeclines = new Set<string>();

  /** Tag for "you were removed" notices, sent the same way as closure notices. */
  private async removalTag(groupId: string) {
    return toHex(await sha256(new TextEncoder().encode(`keyhold-chat-web/v1/removal:${groupId}`))).slice(0, 32);
  }

  /**
   * Close chat (repo owner): tell the members, delete the repo, then drop this room's secrets.
   * History stays on every device until someone uses Delete chat.
   */
  async closeChat(g: Group, reason: 'closed' | 'moved' = 'closed') {
    if (!this.isOwner(g)) throw new Error('Only the person who started this chat can close it.');
    const r = this.fill(g);
    // Retiring a duplicate DM room (rule 2): only someone who joined it needs a closure notice. The
    // notice can't name the room, so an invited peer's app would also drop the invitation to the
    // room that stays, which went out at the same moment.
    const others = new Set(
      (reason === 'moved' ? g.members().filter((m) => !m.pending).map((m) => m.address) : [...g.members().map((m) => m.address), ...r.invited]).filter((a) => a !== this.address),
    );
    const tell = g.active && g.members().some((m) => m.address !== this.address);
    const plan = [...(tell ? ['Telling the members'] : []), ...(others.size ? ['Leaving closure notices'] : []), 'Deleting the repo on GitHub', 'Erasing this chat\u2019s keys'];
    await this.activities.run(reason === 'moved' ? 'Retiring the old chat' : 'Closing the chat', plan, async (t) => {
      if (tell) await g.send({ t: 'sys.close', reason }).catch((e) => this.dropUnsent(g, e));
      const tag = await this.closureTag(g.id);
      if (others.size) t.step('Leaving closure notices');
      for (const a of others) {
        t.detail(`Telling @${loginFrom(a)}'s app`);
        await this.ghFetch(`${CONFIG.worker}/closures`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: loginFrom(a), tag }),
        }).catch(() => undefined);
      }
      t.step('Deleting the repo on GitHub');
      const del = await this.ghFetch(`${CONFIG.api}/repos/${g.space}`, { method: 'DELETE', headers: { Accept: 'application/vnd.github+json' } });
      if (del.status !== 204 && del.status !== 404) throw new Error(`GitHub didn't delete the chat's repo (${del.status}). The chat is still open.`);
      t.step('Erasing this chat\u2019s keys');
      await this.endRoom(g.id, { how: reason, by: this.address, at: Date.now() });
    }, { key: this.convoKey(r), space: g.space });
  }

  /** Quit chat (not the owner): leave the group, then the repo. History stays here. */
  async quitChat(g: Group) {
    if (this.isOwner(g)) throw new Error('You started this chat, so you can close it but not quit it.');
    const r = this.fill(g);
    await this.activities.run('Leaving the chat', [...(g.active ? ['Leaving the encryption'] : []), 'Leaving the repo on GitHub', 'Erasing this chat\u2019s keys'], async (t) => {
      if (g.active) await g.leave();
      t.step('Leaving the repo on GitHub');
      // The owner's app removes our access anyway once it sees we left; this is just quicker.
      await this.ghFetch(`${CONFIG.api}/repos/${g.space}/collaborators/${encodeURIComponent(this.login)}`, { method: 'DELETE' }).catch(() => undefined);
      t.step('Erasing this chat\u2019s keys');
      await this.endRoom(g.id, { how: 'quit', by: this.address, at: Date.now() });
    }, { key: this.convoKey(r), space: g.space });
  }

  /** Mark a room ended and delete its secrets (they must not outlive the room). */
  private async endRoom(groupId: string, ended: NonNullable<ChatRecord['ended']>) {
    const r = this.record(groupId);
    if (!r.ended) {
      r.ended = ended;
      await this.saveRecord(r);
    }
    await this.chat!.groups.get(groupId)?.end();
    this.bump();
  }

  /**
   * Delete chat: erase my copy of the history, every room of the conversation. A live room stays
   * live (new messages still arrive); ended rooms go away completely, with their leftovers.
   */
  async deleteHistory(key: string) {
    const c = this.convo(key);
    if (!c) return;
    for (const r of c.rooms) {
      // Up to the newest message this browser has, by its own (sender's) time: never this
      // browser's clock, which may run ahead and would hide what arrives next.
      const newest = await this.db.lastMessage<MsgRecord>(r.groupId, () => true);
      const newestReal = await this.db.lastMessage<MsgRecord>(r.groupId, (m) => m.kind !== 'system');
      if (newest) await this.applyClear(r, newest.ts, newestReal?.id, true);
      const g = this.chat!.groups.get(r.groupId);
      if (!g || !g.active) await this.purgeRoom(r);
      await this.saveRecord(r);
    }
    this.bump();
  }

  async block(address: string) {
    const c = this.liveDm(address);
    const invs = this.pendingInvites().filter((inv) => inv.from === address && inv.status === 'invited');
    await this.activities.run(`Blocking @${loginFrom(address)}`, ['Saving the block', ...(c?.live ? ['Ending your chat'] : []), ...(invs.length ? ['Declining their invitations'] : [])], async (t) => {
      this.blocked.add(address);
      await this.db.put('kv', Date.now(), `block:${address}`);
      await this.syncBlock(address, true);
      if (c?.live) {
        t.step('Ending your chat');
        if (this.isOwner(c.live)) await this.closeChat(c.live);
        else await this.quitChat(c.live);
      }
      if (invs.length) t.step('Declining their invitations');
      for (const inv of invs) await this.declineInvite(inv.key).catch(() => undefined);
      this.bump();
    }, { anyCall: false });
  }

  async unblock(address: string) {
    this.blocked.delete(address);
    await this.db.del('kv', `block:${address}`);
    await this.syncBlock(address, false);
    this.bump();
  }

  async rename(g: Group, name: string) {
    await this.activities.run('Renaming the group', ['Saving the new name', 'Updating the chat'], async (t) => {
      await g.send({ t: 'meta', name }).catch((e) => {
        this.dropUnsent(g, e);
        throw e;
      });
      t.step('Updating the chat');
      await this.syncGroup(g);
    }, { key: this.convoKey(this.record(g.id)), space: g.space, anyCall: false });
  }

  /** Set (a data URL from makeAvatar) or remove ('') the group picture. Admins only, like the name. */
  async setAvatar(g: Group, avatar: string) {
    if (avatar && !safeAvatar(avatar)) throw new Error('This picture can\u2019t be used.');
    await this.activities.run(avatar ? 'Changing the group picture' : 'Removing the group picture', ['Saving the picture', 'Updating the chat'], async (t) => {
      await g.send({ t: 'meta', avatar }).catch((e) => {
        this.dropUnsent(g, e);
        throw e;
      });
      t.step('Updating the chat');
      await this.syncGroup(g);
    }, { key: this.convoKey(this.record(g.id)), space: g.space, anyCall: false });
  }

  // ---- messages ----

  messages(groupId: string) {
    return this.db.messages<MsgRecord>(groupId);
  }

  // ---- search (this browser only) ----

  /** Searchable messages by room, read once per search and again only for rooms this tab wrote to. */
  private searchCache = new Map<string, { stamp: string; items: { m: MsgRecord; text: string }[] }>();

  /**
   * Messages on this browser whose text contains `query`, by conversation, newest first. `only`
   * limits it to one conversation. Reads IndexedDB only: nothing leaves the browser.
   */
  async searchMessages(query: string, only?: string): Promise<SearchResult[]> {
    const q = foldQuery(query);
    if (!q) return [];
    const out: SearchResult[] = [];
    for (const c of this.conversations()) {
      if (only && c.key !== only) continue;
      const hits: SearchHit[] = [];
      for (const r of c.rooms) {
        for (const it of await this.searchable(r.groupId)) {
          const ranges = findAll(it.text, q);
          if (ranges.length) hits.push({ m: it.m, text: it.text, ranges });
        }
      }
      if (!hits.length) continue;
      hits.sort((a, b) => b.m.ts - a.m.ts);
      out.push({ convo: c, hits });
    }
    return out.sort((a, b) => b.hits[0]!.m.ts - a.hits[0]!.m.ts);
  }

  /** Forget what search read, so the next search reads this browser's messages afresh. */
  endSearch() {
    this.searchCache.clear();
  }

  private async searchable(groupId: string) {
    const stamp = this.db.messageStamp(groupId);
    const hit = this.searchCache.get(groupId);
    if (hit?.stamp === stamp) return hit.items;
    const items: { m: MsgRecord; text: string }[] = [];
    for (const m of await this.messages(groupId)) {
      const text = searchableText(m);
      if (text) items.push({ m, text });
    }
    this.searchCache.set(groupId, { stamp, items });
    return items;
  }

  /** Messages from others after the newest read mark. */
  private async countUnread(r: ChatRecord) {
    const to = r.readTo ?? 0;
    return (await this.messages(r.groupId)).filter((m) => !m.mine && m.kind !== 'system' && !m.deleted && m.ts > to).length;
  }

  /** Send a text. It shows at once as "Sending…", and stays as "Not sent" with Retry if it fails. */
  async send(g: Group, body: string, reply?: string) {
    const item: Sending = { id: Math.random().toString(36).slice(2), body, ts: Date.now(), ...(reply ? { reply } : {}) };
    this.sending.set(g.id, [...(this.sending.get(g.id) ?? []), item]);
    this.bump();
    await this.deliver(g, item);
  }

  /** Send files in order. Each shows at once with its local preview, and stays as "not sent" with Retry if it fails. The caption (and the reply) go with the first. */
  async sendFiles(g: Group, files: File[], caption?: string, reply?: string) {
    const big = files.find((f) => f.size > MAX_FILE_BYTES);
    if (big) throw new Error(`${big.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    const items: Sending[] = files.map((file, i) => ({ id: Math.random().toString(36).slice(2), ts: Date.now(), file, caption: i === 0 ? caption : undefined, ...(i === 0 && reply ? { reply } : {}), preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined }));
    this.sending.set(g.id, [...(this.sending.get(g.id) ?? []), ...items]);
    this.bump();
    for (const item of items) await this.deliver(g, item);
  }

  /**
   * Forward a message to other chats: each gets a new copy, encrypted for that chat and marked as
   * forwarded (who wrote it isn't said). A file is downloaded from this chat and uploaded again.
   * Each copy shows in its chat as it goes, with Retry if it fails there.
   */
  async forward(m: MsgRecord, from: Group | undefined, to: Group[]) {
    let file: File | undefined;
    if (m.kind === 'attachment' && m.file) {
      if (!from) throw new Error('This file is no longer available.');
      const blob = await this.fetchFile(from, m.file);
      file = new File([blob], m.file.name ?? 'file', { type: m.file.mime ?? blob.type });
    } else if (m.kind !== 'text' || m.body === undefined) return;
    await Promise.all(to.map((g) => {
      const item: Sending = file
        ? { id: Math.random().toString(36).slice(2), ts: Date.now(), fwd: true, file, caption: m.caption, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined }
        : { id: Math.random().toString(36).slice(2), ts: Date.now(), fwd: true, body: m.body };
      this.sending.set(g.id, [...(this.sending.get(g.id) ?? []), item]);
      this.bump();
      return this.deliver(g, item);
    }));
  }

  /** Chats a message can be forwarded to: ones you can write in now. */
  forwardTargets(): Convo[] {
    return this.conversations().filter((c) => {
      const g = c.live;
      if (!g || this.chatBusy.has(c.key) || (c.peer && this.blocked.has(c.peer))) return false;
      return !c.dm || g.members().filter((x) => !x.pending).length > 1;
    });
  }

  /** May I pin messages in this chat? In a DM both people may; in a group, its admins. */
  canPin(g: Group | undefined): boolean {
    return !!g?.active && (this.isDm(g) || g.policy.admins.includes(this.identity?.fingerprint ?? ''));
  }

  /** Pin a message to the top of the chat, for everyone in it, or take it off. */
  async pinMessage(g: Group, ref: string, on: boolean) {
    const key = `${g.id}/${ref}`;
    if (this.pinning.has(key)) return;
    this.pinning.set(key, on);
    this.bump();
    const clear = () => {
      if (!this.pinning.has(key)) return;
      this.pinning.delete(key);
      this.bump();
    };
    try {
      await g.send({ t: 'pin', ref, on });
    } catch (e) {
      this.dropUnsent(g, e);
      clear();
      throw new Error(on ? 'Message not pinned. Try again in a moment.' : 'Message not unpinned. Try again in a moment.', { cause: e });
    }
    setTimeout(clear, SETTLE_MS);
  }

  /** Pin a chat to the top of the list, on all this account's browsers, or take it off. */
  async pinChat(key: string, on: boolean) {
    this.pinnedChats.set(key, { on, at: Math.max(Date.now(), (this.pinnedChats.get(key)?.at ?? 0) + 1) });
    this.bump();
    await this.db.put('kv', Object.fromEntries(this.pinnedChats), PINNED_CHATS_KEY);
    await this.syncPinChat(key);
  }

  async retrySend(g: Group, id: string) {
    const item = this.sending.get(g.id)?.find((p) => p.id === id);
    if (!item || !item.failed) return;
    item.failed = undefined;
    this.bump();
    await this.deliver(g, item);
  }

  /** Remove: the bubble goes, and keyhold stops trying to send the saved message. */
  discardSend(groupId: string, id: string) {
    const item = this.sending.get(groupId)?.find((p) => p.id === id);
    if (item?.preview) URL.revokeObjectURL(item.preview);
    this.sending.set(groupId, (this.sending.get(groupId) ?? []).filter((p) => p.id !== id));
    // Not once it is sent: then there is nothing left to stop.
    if (item?.msgId && !item.sentId) void this.chat?.groups.get(groupId)?.discardUnsent(item.msgId).catch(() => undefined);
    this.bump();
  }

  private async deliver(g: Group, item: Sending) {
    let sent: { id: string };
    try {
      if (item.msgId) {
        // Retry: the same encrypted message (and mail id) again. Nothing to post means a copy
        // landed after all (its reply was lost), and the chat has it now.
        await g.resend(item.msgId);
        sent = { id: item.msgId };
      } else if (item.file) {
        const data = new Uint8Array(await item.file.arrayBuffer());
        sent = await g.sendAttachment(data, { name: item.file.name, mime: item.file.type || undefined, caption: item.caption, reply: item.reply, ...(item.fwd ? { fwd: true as const } : {}) });
      } else sent = await g.send({ t: 'text', body: item.body ?? '', ...(item.reply ? { reply: item.reply } : {}), ...(item.fwd ? { fwd: true as const } : {}) });
    } catch (e) {
      this.claimUnsent(g, item, e);
      await this.syncGroup(g).catch(() => undefined);
      if (item.sentId) return; // the sync found it landed
      item.failed = this.isUnreachable(g) ? "Can't reach this chat right now. Try again in a moment." : !g.active ? 'This chat has ended' : this.noteError(e);
      this.bump();
      return;
    }
    this.markSent(g.id, item, sent.id);
    // No sync right behind the send: the next message typed would wait for it (three requests in
    // a row). The chat's regular check follows in a few seconds, and sees our write as a change.
    this.lastCheck.set(g.id, Date.now());
  }

  /** The real message is stored by now; the screen drops this bubble as soon as it shows that one. */
  private markSent(groupId: string, item: Sending, id: string) {
    if (item.sentId) return;
    item.sentId = id;
    item.failed = undefined;
    this.bump();
    setTimeout(() => this.discardSend(groupId, item.id), SETTLE_MS);
  }

  /** A failed send: which saved, encrypted message is this bubble's (a burst fails together). */
  private claimUnsent(g: Group, item: Sending, e: unknown) {
    if (item.msgId) return;
    const taken = new Set((this.sending.get(g.id) ?? []).map((p) => p.msgId));
    const m = (unsentMessages(e) ?? []).find((u) => !taken.has(u.id) && sameContent(item, u));
    if (m) item.msgId = m.id;
  }

  /**
   * A send the person didn't see as a bubble (a reaction, a delete, a name, a moved copy) failed:
   * keyhold keeps it to send again, but the app sends anew when asked, so drop the saved copy.
   */
  private dropUnsent(g: Group, e: unknown) {
    for (const m of unsentMessages(e) ?? []) if (!isBubble(m)) void g.discardUnsent(m.id).catch(() => undefined);
  }

  /**
   * After a reload: messages keyhold saved but couldn't post show as "Not sent" with Retry and
   * Remove. Other kinds the app sends again itself when needed.
   */
  private async restoreUnsent(g: Group) {
    for (const m of g.unsent()) {
      if (!isBubble(m)) {
        await g.discardUnsent(m.id).catch(() => undefined);
        continue;
      }
      const list = this.sending.get(g.id) ?? [];
      if (list.some((p) => p.msgId === m.id)) continue;
      const item: Sending = { id: `unsent-${m.id}`, msgId: m.id, ts: m.ts, failed: 'Not sent', ...('reply' in m && m.reply ? { reply: m.reply } : {}), ...('fwd' in m && m.fwd ? { fwd: true } : {}) };
      if (m.t === 'text') item.body = m.body;
      else if (m.t === 'attachment') {
        item.file = new File([], m.file.name ?? 'file', { type: m.file.mime ?? '' });
        item.size = m.file.size;
        item.caption = m.caption;
      }
      this.sending.set(g.id, [...list, item]);
    }
  }

  /** Add or take back my reaction. Shows at once; on failure it goes back and the error is thrown. */
  async react(g: Group, ref: string, emoji: string, add: boolean) {
    const key = `${g.id}/${ref}/${emoji}`;
    const cur = this.reacting.get(key);
    if (cur && !cur.sent) return; // still sending the last tap
    const entry: Reacting = { add };
    this.reacting.set(key, entry);
    this.bump();
    try {
      // Explicit on/off: two of my browsers adding the same reaction must not cancel out. Older
      // apps ignore `on` and toggle, as they always did.
      await g.send({ t: 'react', ref, emoji, on: add } as AppContent);
    } catch (e) {
      this.dropUnsent(g, e);
      this.reacting.delete(key);
      this.bump();
      throw new Error(`Reaction not sent. Try again in a moment.`, { cause: e });
    }
    entry.sent = true;
    this.bump();
    setTimeout(() => {
      if (this.reacting.get(key) === entry) {
        this.reacting.delete(key);
        this.bump();
      }
    }, SETTLE_MS);
  }

  /** Reactions on one message, with mine that are still on their way applied. */
  shownReactions(m: MsgRecord): { emoji: string; who: string[]; pending: boolean }[] {
    const out = Object.entries(m.reactions ?? {}).map(([emoji, who]) => ({ emoji, who, pending: false }));
    const prefix = `${m.groupId}/${m.id}/`;
    for (const [k, r] of this.reacting) {
      if (!k.startsWith(prefix)) continue;
      const emoji = k.slice(prefix.length);
      let row = out.find((x) => x.emoji === emoji);
      if (!row) out.push((row = { emoji, who: [], pending: false }));
      const others = row.who.filter((a) => a !== this.address);
      row.who = r.add ? [...others, this.address] : others;
      row.pending = !r.sent;
    }
    return out.filter((x) => x.who.length > 0 || x.pending);
  }

  async deleteMessage(g: Group, ref: string) {
    const key = `${g.id}/${ref}`;
    this.deleting.add(key);
    this.bump();
    try {
      await g.send({ t: 'delete', ref });
    } catch (e) {
      this.dropUnsent(g, e);
      this.deleting.delete(key);
      this.bump();
      throw new Error(`Message not deleted. Try again in a moment.`, { cause: e });
    }
    setTimeout(() => {
      this.deleting.delete(key);
      this.bump();
    }, SETTLE_MS);
  }

  /** Replace the text of my message. Shows at once as "Saving…"; on failure it goes back and the error is thrown. */
  async editMessage(g: Group, ref: string, body: string) {
    const key = `${g.id}/${ref}`;
    // A newer edit takes over the shown text; each clears only its own.
    const entry = { body };
    this.editing.set(key, entry);
    this.bump();
    const clear = () => {
      if (this.editing.get(key) !== entry) return;
      this.editing.delete(key);
      this.bump();
    };
    try {
      await g.send({ t: 'edit', ref, body });
    } catch (e) {
      this.dropUnsent(g, e);
      clear();
      throw new Error(`Edit not saved. Try again in a moment.`, { cause: e });
    }
    // The edit is stored by now (our own messages are applied as they're sent).
    setTimeout(clear, SETTLE_MS);
  }

  /** Run a slow chat-wide action; the chat shows `label` and takes no other action until it ends. */
  async chatAction<T>(key: string, label: string, fn: () => Promise<T>): Promise<T> {
    if (this.chatBusy.has(key)) throw new Error('Still working on the last change. Please wait.');
    this.chatBusy.set(key, label);
    this.bump();
    try {
      return await fn();
    } finally {
      this.chatBusy.delete(key);
      this.bump();
    }
  }

  /**
   * An attachment's bytes: from this tab's memory, else from this browser's store (pictures sent or
   * opened here before, also after a reload), else downloaded and decrypted once, then kept.
   */
  fetchFile(g: Group, file: AttachmentRef): Promise<Blob> {
    let p = this.files.get(file.ref);
    if (!p) {
      const blob = (data: Uint8Array) => new Blob([data as Uint8Array<ArrayBuffer>], { type: servedType(file.mime) });
      p = (async () => {
        const kept = await this.readKept(file.ref).catch(() => undefined);
        if (kept) return blob(kept);
        const data = await g.fetchAttachment(file);
        void this.keepFile(g.id, file.ref, data);
        return blob(data);
      })();
      p.catch(() => this.files.delete(file.ref));
      this.files.set(file.ref, p);
    }
    return p;
  }

  /** Has this browser kept this attachment? (Tests and the screen's first paint.) */
  async hasKeptFile(ref: string): Promise<boolean> {
    return (await this.keptFiles()).has(ref);
  }

  private keptFiles(): Promise<Map<string, KeptFile>> {
    return (this.keptIndex ??= this.db.get<Record<string, KeptFile>>('kv', FILES_INDEX).then(
      (v) => new Map(Object.entries(v ?? {})),
      () => new Map(),
    ));
  }

  /** One change to the kept files at a time, so the index and the store agree. */
  private keptStep<T>(fn: (idx: Map<string, KeptFile>) => Promise<T>): Promise<T | undefined> {
    const run = this.keptWork.then(async () => fn(await this.keptFiles()));
    this.keptWork = run.catch(() => undefined);
    return run.catch(() => undefined);
  }

  private saveKeptIndex(idx: Map<string, KeptFile>) {
    return this.db.put('kv', Object.fromEntries(idx), FILES_INDEX);
  }

  private async readKept(ref: string): Promise<Uint8Array | undefined> {
    const idx = await this.keptFiles();
    const e = idx.get(ref);
    if (!e) return undefined;
    const data = await this.db.get<Uint8Array>('files', ref);
    if (!(data instanceof Uint8Array)) {
      void this.keptStep(async (i) => { if (i.delete(ref)) await this.saveKeptIndex(i); });
      return undefined;
    }
    if (Date.now() - e.t > FILE_TOUCH_MS) {
      void this.keptStep(async (i) => {
        const x = i.get(ref);
        if (!x) return;
        x.t = Date.now();
        await this.saveKeptIndex(i);
      });
    }
    return data;
  }

  /** Keep an attachment's decrypted bytes in this browser; the least recently viewed go past the limit. */
  private keepFile(groupId: string, ref: string, data: Uint8Array): Promise<unknown> {
    if (data.byteLength > FILES_KEPT_BYTES || this.stopped) return Promise.resolve();
    return this.keptStep(async (idx) => {
      if (idx.has(ref)) return;
      // A chat deleted meanwhile keeps nothing.
      const r = [...this.records.values()].find((x) => x.groupId === groupId);
      if (r?.purged) return;
      await this.db.put('files', data, ref);
      idx.set(ref, { g: groupId, n: data.byteLength, t: Date.now() });
      let total = 0;
      for (const e of idx.values()) total += e.n;
      const gone: string[] = [];
      for (const [k, e] of [...idx].sort((a, b) => a[1].t - b[1].t)) {
        if (total <= FILES_KEPT_BYTES) break;
        if (k === ref) continue;
        total -= e.n;
        idx.delete(k);
        gone.push(k);
      }
      if (gone.length) await this.db.delMany('files', gone);
      await this.saveKeptIndex(idx);
    });
  }

  /** Forget kept files: of messages deleted here or for everyone, or of a whole chat room. */
  private dropKept(which: { refs?: Iterable<string>; groupId?: string }): Promise<unknown> {
    const refs = new Set(which.refs ?? []);
    if (!refs.size && !which.groupId) return Promise.resolve();
    for (const k of refs) this.files.delete(k);
    return this.keptStep(async (idx) => {
      const gone = [...idx].filter(([k, e]) => refs.has(k) || (which.groupId !== undefined && e.g === which.groupId)).map(([k]) => k);
      for (const k of gone) {
        idx.delete(k);
        this.files.delete(k);
      }
      if (!gone.length) return;
      await this.db.delMany('files', gone);
      await this.saveKeptIndex(idx);
    });
  }

  private async put(m: MsgRecord) {
    await this.db.put('messages', m);
    this.backupMsg(m);
  }

  // ---- history backup ----

  /** What the backup holds, as last read or written: bucket -> message id -> canonical JSON and time. */
  private histHave = new Map<string, Map<string, { j: string; ts: number }>>();
  /** Backup changes not yet in the synced store's queue (null clears a message), and when each is due. */
  private histQueue = new Map<string, { bucket: string; groupId: string; id: string; m: MsgRecord | null; due: number }>();
  /** The next drain takes everything, due or not (syncNow, so scenarios needn't wait). */
  private histAll = false;

  private backupMsg(m: MsgRecord) {
    if (!backable(m)) return;
    const bucket = histBucket(m.groupId, m.ts);
    const k = `${bucket}\n${m.id}`;
    const now = Date.now();
    const due = m.deleted ? now : m.fromDevice !== undefined && m.fromDevice === this.identity?.deviceId ? now + HIST_OWN_MS : now + HIST_OTHER_MS + Math.random() * HIST_OTHER_MS;
    // A message changed again (a reaction) keeps its place: the wait never grows.
    const before = this.histQueue.get(k)?.due;
    this.histQueue.set(k, { bucket, groupId: m.groupId, id: m.id, m, due: before !== undefined ? Math.min(before, due) : due });
  }

  /** Clear messages of a room from the backup: those `drop` picks, or all. */
  private unbackup(groupId: string, drop: (id: string, ts: number) => boolean = () => true) {
    for (const [bucket, have] of this.histHave) {
      if (!bucket.startsWith(`${groupId}:`)) continue;
      for (const [id, e] of have) if (drop(id, e.ts)) this.histQueue.set(`${bucket}\n${id}`, { bucket, groupId, id, m: null, due: 0 });
    }
    for (const [k, q] of this.histQueue) if (q.groupId === groupId && q.m && drop(q.id, q.m.ts)) this.histQueue.set(k, { ...q, m: null, due: 0 });
  }

  /** Move queued backup changes into the synced store's queue, skipping what it already holds. */
  private async drainHistory() {
    const p = this.personal;
    if (!p || !this.histQueue.size) return;
    const all = this.histAll;
    this.histAll = false;
    const now = Date.now();
    const byBucket = new Map<string, { groupId: string; fields: Record<string, unknown> }>();
    for (const [k, q] of this.histQueue) {
      if (!all && q.due > now) continue;
      this.histQueue.delete(k);
      const have = this.histHave.get(q.bucket);
      const j = q.m ? canon(histValue(q.m)) : undefined;
      if (q.m ? have?.get(q.id)?.j === j : !have?.has(q.id)) continue;
      const b = byBucket.get(q.bucket) ?? { groupId: q.groupId, fields: {} };
      b.fields[`m:${q.id}`] = q.m ? histValue(q.m) : undefined;
      byBucket.set(q.bucket, b);
      const h = have ?? new Map();
      if (q.m) h.set(q.id, { j: j!, ts: q.m.ts });
      else h.delete(q.id);
      this.histHave.set(q.bucket, h);
    }
    for (const [bucket, b] of byBucket) {
      const job: Promise<void> = p.set('history', bucket, { g: b.groupId, ...b.fields }, { g: 'once' })
        .catch(() => {
          // Not queued: forget what we assumed is there, so the next start-up check sends it again.
          this.histHave.delete(bucket);
        })
        .finally(() => this.inflight.delete(job));
      this.inflight.add(job);
    }
  }

  /** Another browser's backup of a room for a month: add the messages this browser doesn't have. */
  private async applyHistory(bucket: string, v: Record<string, unknown>) {
    const groupId = typeof v.g === 'string' ? v.g : undefined;
    if (!groupId) return;
    const r = this.records.get(groupId);
    const have = new Map<string, { j: string; ts: number }>();
    let oldest = Infinity;
    let newest: MsgRecord | undefined;
    let changed = false;
    for (const [f, val] of Object.entries(v)) {
      if (!f.startsWith('m:') || !val || typeof val !== 'object') continue;
      const m = { ...(val as MsgRecord), groupId, id: f.slice(2) };
      if (typeof m.ts !== 'number' || typeof m.kind !== 'string') continue;
      have.set(m.id, { j: canon(val), ts: m.ts });
      // Deleted here (Delete chat) or gone for good: not brought back.
      if (r && (r.purged || (r.clearedAt !== undefined && m.ts <= r.clearedAt))) continue;
      const local = await this.db.get<MsgRecord>('messages', [groupId, m.id]);
      if (!local) {
        await this.db.put('messages', m);
        changed = true;
        oldest = Math.min(oldest, m.ts);
        if (m.kind !== 'system' && (!newest || m.ts > newest.ts)) newest = m;
      } else if (m.deleted && !local.deleted) {
        // Deleted for everyone while this browser wasn't looking: deletes only go one way.
        await this.db.put('messages', { ...local, deleted: true, body: undefined, file: undefined, caption: undefined });
        if (local.file) void this.dropKept({ refs: [local.file.ref] });
        changed = true;
      } else if (typeof m.pinAt === 'number' && m.pinAt > (local.pinAt ?? 0) && !local.deleted) {
        // Pinned or unpinned while this browser wasn't in the chat.
        await this.db.put('messages', { ...local, pinned: m.pinned, pinAt: m.pinAt });
        changed = true;
      }
    }
    this.histHave.set(bucket, have);
    if (!r || !changed) return;
    if (newest && newest.ts >= r.lastTs) {
      r.lastTs = newest.ts;
      r.lastText = previewText(newest);
      // Restored isn't read: this browser doesn't write a read mark for it (one it reads later does).
      if (!r.unread && !this.pushed.has(`r/${r.groupId}`)) this.pushed.set(`r/${r.groupId}`, `read:${r.lastTs}`);
    }
    // Messages after the synced read mark are unread here too (and the mark isn't moved past them).
    if (r.readTo !== undefined) r.unread = await this.countUnread(r);
    // The earlier messages came from the backup: they are on this browser now.
    if (r.joinedAt && oldest < r.joinedAt) r.joinedAt = undefined;
    await this.saveRecord(r);
  }

  /** Once per start: send up whatever this browser has that the backup doesn't (older browsers' history above all). */
  private async fillBackup() {
    for (const r of [...this.records.values()]) {
      if (r.purged || this.stopped) continue;
      for (const m of await this.messages(r.groupId)) {
        if (!backable(m) || (r.clearedAt !== undefined && m.ts <= r.clearedAt)) continue;
        if (!this.histHave.get(histBucket(m.groupId, m.ts))?.has(m.id)) this.backupMsg(m);
      }
    }
  }

  /** `at`: when it happened, if not now (never later than now). */
  private async systemNote(groupId: string, body: string, at?: number) {
    const ts = at !== undefined && at < Date.now() ? at : Date.now();
    await this.put({ groupId, id: `sys-${ts}-${Math.random().toString(36).slice(2, 8)}`, ts, from: '', fromFp: '', mine: false, kind: 'system', body });
  }

  /** A message changed after it arrived: if the chat list shows it, show what it is now. */
  private async refreshPreview(r: ChatRecord, changed: MsgRecord) {
    if (changed.ts < r.lastTs) return;
    const text = previewText(changed);
    if (r.lastText === text) return;
    r.lastText = text;
    await this.saveRecord(r);
  }

  private async onMessage(g: Group, m: ReceivedMessage) {
    const msg = m.message;
    const mine = m.from.fingerprint === this.identity?.fingerprint;
    const base = { groupId: g.id, id: msg.id, ts: msg.ts, from: m.from.address, fromFp: m.from.fingerprint, fromDevice: m.from.deviceId, mine };
    const r = this.fill(g);
    if (mine) {
      // A message of ours that a send or Retry left "Not sent" landed after all.
      const pending = this.sending.get(g.id)?.find((p) => p.msgId === msg.id);
      if (pending) this.markSent(g.id, pending, msg.id);
    }
    if (msg.t === 'sys.close') {
      // Only the repo owner can end the room, under the key this account trusts for them: a
      // member's device that only claims the owner's address can't.
      const owner = toAddress(g.space.split('/')[0]!.toLowerCase());
      if (!mine && m.from.address === owner && m.from.fingerprint === (await this.trustedKey(owner))) {
        this.toEnd.set(g.id, { how: msg.reason === 'moved' ? 'moved' : 'closed', by: owner, at: msg.ts });
      }
      return;
    }
    if (r.purged) return;
    // A member's app (or someone who wrote their own) can send anything: one that isn't shaped
    // like the type it names is skipped, so it can't stop this chat from going on.
    if (!wellFormed(msg)) return;
    // Another browser deleted the chat and this one is still catching up to what that one had.
    if (r.dropTo !== undefined && msg.ts <= r.dropTo) {
      if (msg.id === r.dropUntil) {
        r.dropTo = undefined;
        r.dropUntil = undefined;
        await this.saveRecord(r);
      }
      return;
    }
    const touch = async (preview: string) => {
      r.lastTs = Math.max(r.lastTs, msg.ts);
      r.lastText = preview;
      if (!mine && msg.ts > (r.readTo ?? 0)) this.arrived(g, r, m.from.address, preview);
      await this.saveRecord(r);
    };
    // Delivery is at least once: a message already stored (maybe edited or reacted to since) stays as it is.
    if ((msg.t === 'text' || msg.t === 'attachment') && (await this.db.get('messages', [g.id, msg.id]))) return;
    // Delivered again after Delete chat removed it: stays deleted.
    if ((msg.t === 'text' || msg.t === 'attachment') && r.clearedAt !== undefined && msg.ts <= r.clearedAt && (await this.clearedIds(g.id)).has(msg.id)) return;
    switch (msg.t) {
      case 'text': {
        // A copy of a message from a retired duplicate room (rule 2): shown only if not here already.
        const moved = (msg as { moved?: unknown }).moved;
        if (typeof moved === 'string' && (await this.inConvo(r, moved))) break;
        await this.put({ ...base, kind: 'text', body: msg.body, ...(msg.reply ? { reply: msg.reply } : {}), ...(msg.fwd ? { fwd: true } : {}), ...(typeof moved === 'string' ? { movedFrom: moved } : {}) });
        await touch(msg.body);
        break;
      }
      case 'attachment': {
        // Our own upload: keep the local copy so the picture shows without downloading it again.
        const local = mine ? this.sending.get(g.id)?.find((p) => p.file && p.file.name === msg.file.name && p.file.size === msg.file.size) : undefined;
        if (local?.file && !this.files.has(msg.file.ref)) {
          this.files.set(msg.file.ref, Promise.resolve(local.file));
          // And in this browser's store, so it still shows at once after a reload.
          const ref = msg.file.ref;
          void local.file.arrayBuffer().then((b) => this.keepFile(g.id, ref, new Uint8Array(b)), () => undefined);
        }
        await this.put({ ...base, kind: 'attachment', file: msg.file, caption: msg.caption, ...(msg.reply ? { reply: msg.reply } : {}), ...(msg.fwd ? { fwd: true } : {}) });
        await touch(previewText({ ...base, kind: 'attachment', file: msg.file, caption: msg.caption }));
        break;
      }
      case 'edit': {
        const cur = await this.db.get<MsgRecord>('messages', [g.id, msg.ref]);
        // Only the author (by the key that signed both) edits, only text, and in the chat's order:
        // an edit delivered again is skipped, so it can't bring back older text.
        if (cur && cur.fromFp === m.from.fingerprint && cur.kind === 'text' && !cur.deleted && typeof msg.body === 'string' && !cur.editIds?.includes(msg.id)) {
          const now: MsgRecord = { ...cur, body: msg.body, edited: true, editIds: [...(cur.editIds ?? []), msg.id].slice(-50) };
          await this.put(now);
          await this.refreshPreview(r, now);
        }
        break;
      }
      case 'delete': {
        const cur = await this.db.get<MsgRecord>('messages', [g.id, msg.ref]);
        if (cur && cur.fromFp === m.from.fingerprint) {
          const gone: MsgRecord = { ...cur, deleted: true, body: undefined, file: undefined, caption: undefined };
          await this.put(gone);
          if (cur.file) void this.dropKept({ refs: [cur.file.ref] });
          await this.refreshPreview(r, gone);
        }
        break;
      }
      case 'pin': {
        const cur = await this.db.get<MsgRecord>('messages', [g.id, msg.ref]);
        // Both people in a DM, a group's admins; only a message that's still there; newest wins.
        const may = this.isDm(g) || g.policy.admins.includes(m.from.fingerprint);
        if (!cur || !may || cur.kind === 'system' || cur.deleted || typeof msg.on !== 'boolean' || msg.ts < (cur.pinAt ?? 0)) break;
        if (msg.ts === cur.pinAt && !!cur.pinned === msg.on) break; // delivered again
        await this.put({ ...cur, pinned: msg.on ? { by: m.from.address, at: msg.ts } : undefined, pinAt: msg.ts });
        if (msg.on) await this.put({ ...base, id: `pin-${msg.id}`, kind: 'system', body: mine ? 'You pinned a message' : `@${loginFrom(m.from.address)} pinned a message` });
        break;
      }
      case 'react': {
        const cur = await this.db.get<MsgRecord>('messages', [g.id, msg.ref]);
        // A toggle: if the same reaction message were applied twice it would cancel itself.
        if (cur && !cur.rxIds?.includes(msg.id)) {
          const rx = { ...(cur.reactions ?? {}) };
          const who = new Set(rx[msg.emoji] ?? []);
          const on = (msg as { on?: unknown }).on;
          // New apps say on or off; older ones send a toggle.
          if (on === true) who.add(m.from.address);
          else if (on === false) who.delete(m.from.address);
          else if (who.has(m.from.address)) who.delete(m.from.address);
          else who.add(m.from.address);
          rx[msg.emoji] = [...who];
          if (!rx[msg.emoji]!.length) delete rx[msg.emoji];
          await this.put({ ...cur, reactions: rx, rxIds: [...(cur.rxIds ?? []), msg.id].slice(-200) });
        }
        break;
      }
      case 'meta': {
        // keyhold takes names and pictures only from admins; the notes follow the same rule.
        if (!g.policy.admins.includes(m.from.fingerprint)) break;
        const who = mine ? 'You' : `@${loginFrom(m.from.address)}`;
        if (typeof msg.avatar === 'string' && (msg.avatar ? safeAvatar(msg.avatar) : true) && msg.avatar !== r.avatar && msg.ts >= (r.avatarAt ?? 0)) {
          r.avatar = msg.avatar;
          r.avatarAt = msg.ts;
          await this.saveRecord(r);
          // Only a picture-only message is someone changing it; with a name it is the group being
          // made, or an admin repeating both for someone who just joined.
          if (msg.name === undefined) await this.put({ ...base, id: `pic-${msg.id}`, kind: 'system', body: msg.avatar ? `${who} changed the group picture` : `${who} removed the group picture` });
        }
        if (msg.name && msg.name !== r.lastName) {
          r.lastName = msg.name;
          await this.saveRecord(r);
          await this.put({ ...base, id: `meta-${msg.id}`, kind: 'system', body: mine ? `You named the group “${msg.name}”` : `@${loginFrom(m.from.address)} named the group “${msg.name}”` });
        }
        break;
      }
      default:
        break;
    }
    this.bump();
  }

  /** Is this message (or a copy of it) already in any room of r's conversation? */
  private async inConvo(r: ChatRecord, id: string) {
    const key = this.convoKey(r);
    for (const room of this.records.values()) {
      if (this.convoKey(room) !== key) continue;
      if (await this.db.get('messages', [room.groupId, id])) return true;
      if ((await this.messages(room.groupId)).some((x) => x.movedFrom === id)) return true;
    }
    return false;
  }

  private async onEvents(g: Group, events: GroupEvent[]) {
    // New members (and new devices) can't read anything sent before they joined, so an admin
    // repeats the group name whenever the number of devices in the group goes up.
    const r = this.record(g.id);
    const devices = g.members().reduce((n, m) => n + m.devices.length, 0);
    // Or when someone was added or joined: a device taken out and added again keeps the count.
    const shareName = devices > (r.deviceCount ?? 1) || events.some((e) => (e.type === 'added' || e.type === 'joined') && e.address !== this.address);
    if (devices !== r.deviceCount) {
      r.deviceCount = devices;
      await this.saveRecord(r);
    }
    for (const e of events) {
      const who = 'address' in e ? `@${loginFrom(e.address)}` : '';
      if (e.type === 'joined') {
        // At the time they accepted, so it sits before what they could read from then on (not
        // when this app noticed their commit, which can be after messages they already read).
        let at = e.address === this.address ? undefined : e.at;
        if (at !== undefined) {
          // Their clock may be behind ours: never before we invited them.
          const sent = await this.db.lastMessage<MsgRecord>(g.id, (x) => x.kind === 'system' && !!x.body?.startsWith(`Invitation sent to ${who}.`));
          if (sent && at <= sent.ts) at = sent.ts + 1;
        }
        await this.systemNote(g.id, e.address === this.address ? 'You joined. Messages are end-to-end encrypted.' : `${who} joined`, at);
        this.peers.delete(e.address);
        if (r.resets?.[e.address] || r.notJoined?.includes(e.address)) {
          if (r.resets) delete r.resets[e.address];
          r.notJoined = r.notJoined?.filter((a) => a !== e.address);
          await this.saveRecord(r);
        }
      } else if (e.type === 'key-reset') {
        // Their address publishes a new key: the old one can't be used again. A person decides
        // whether to let the new key in (Invite again).
        // Not confirmed: it wasn't brought back with their passkey or code, so it may not be them.
        await this.systemNote(g.id, `${who} has a new encryption key (not confirmed)`);
        r.resets = { ...(r.resets ?? {}), [e.address]: Date.now() };
        await this.saveRecord(r);
        this.peers.delete(e.address);
      } else if (e.type === 'admins-reset') {
        this.toEnd.set(g.id, { how: 'reset', ...(e.admins[0] ? { by: e.admins[0] } : {}), at: Date.now() });
      } else if (e.type === 'left' && e.by && (await this.wasReset(e.fingerprint, e.address))) {
        // The old key, taken out because someone invited the new one (Invite again).
        await this.systemNote(g.id, `${who} was removed after resetting their key`);
      } else if (e.type === 'left' && e.pending) {
        // Declined, or the invitation ran out: nothing waits for them now. Whoever invited can ask again.
        await this.systemNote(g.id, `${who} didn’t join`);
        if (e.address !== this.address && !r.notJoined?.includes(e.address)) {
          r.notJoined = [...(r.notJoined ?? []), e.address];
          await this.saveRecord(r);
        }
      } else if (e.type === 'left') {
        // Removed by an admin (maybe us), or left on their own.
        await this.systemNote(g.id, !e.by ? `${who} left` : e.by.address === this.address ? `You removed ${who}` : `@${loginFrom(e.by.address)} removed ${who}`);
        if (this.isDm(g) && e.address !== this.address && !g.members().some((m) => m.address !== this.address)) {
          r.peerLeft = true;
          await this.saveRecord(r);
        }
      } else if (e.type === 'retracted') {
        // Sent to us after we were already removed (the sender hadn't synced yet): not ours to keep.
        const refs: string[] = [];
        for (const id of e.ids) {
          const x = await this.db.get<MsgRecord>('messages', [g.id, id]);
          if (x?.file) refs.push(x.file.ref);
          await this.db.del('messages', [g.id, id]);
        }
        void this.dropKept({ refs });
        const gone = new Set(e.ids);
        this.unbackup(g.id, (id) => gone.has(id));
        const last = await this.db.lastMessage<MsgRecord>(g.id, (x) => x.kind !== 'system');
        r.lastText = last ? previewText(last) : '';
        await this.saveRecord(r);
      } else if (e.type === 'removed') this.toEnd.set(g.id, { how: 'removed', ...(e.by ? { by: e.by.address } : {}), at: Date.now() });
      else if (e.type === 'access-lost') {
        // Our own repo gone means we closed it (on another device, or on github.com). Someone
        // else's is only unavailable: it may come back, so nothing is deleted and it is retried.
        if (this.isOwner(g) && (await this.ghFetch(`${CONFIG.api}/repos/${g.space}`)).status === 404) {
          this.toEnd.set(g.id, { how: 'closed', by: this.address, at: Date.now() });
        } else {
          // The admin reset their key and their new app deleted the repo before we noticed the reset.
          const v = await g.checkResets().catch(() => undefined);
          if (v?.adminsGone) {
            const admin = g.members().find((m) => m.admin && v.people.some((p) => p.fingerprint === m.fingerprint));
            this.toEnd.set(g.id, { how: 'reset', ...(admin ? { by: admin.address } : {}), at: Date.now() });
          }
        }
      }
      // keyhold opened it, but this browser couldn't keep it (storage full for too long): not a decryption problem.
      else if (e.type === 'undecryptable' && e.reason === 'the app did not take it') await this.systemNote(g.id, 'A message could not be saved in this browser (storage full).');
      else if (e.type === 'undecryptable') await this.systemNote(g.id, 'A message could not be decrypted.');
      // A message the sender's app counted out never arrived (dropped on GitHub, or not posted).
      else if (e.type === 'gap') await this.systemNote(g.id, `A message from @${loginFrom(e.from.address)} may be missing.`);
      // Someone split the group's keys on purpose (admins can remove them, see forkProblem).
      else if (e.type === 'split') await this.systemNote(g.id, `${who} split this group’s keys`);
      else if (e.type === 'moved') await this.systemNote(g.id, e.resent ? `Back on the group’s keys after a split. ${e.resent === 1 ? '1 message was' : `${e.resent} messages were`} sent again.` : 'Back on the group’s keys after a split');
      else if (e.type === 'history-rewritten') await this.systemNote(g.id, 'Someone changed this group’s history');
      else if (e.type === 'history-restored') await this.systemNote(g.id, 'This group’s history is back');
      // A commit everyone ignores: nothing the people in the chat can act on.
      else if (e.type === 'rejected') console.warn(`chat ${g.id}: ignored group change ${e.index} (${e.reason})`);
    }
    // The picture goes with it (inside the same encrypted message: no extra request).
    const avatar = safeAvatar(g.avatar);
    if (shareName && g.active && !this.isDm(g) && (g.name || avatar) && g.policy.admins.includes(this.identity!.fingerprint)) {
      await g.send({ t: 'meta', name: g.name || undefined, avatar }).catch((e) => this.dropUnsent(g, e));
    }
  }

  /** Does this address publish another key than `fingerprint` now? Reads its directory. */
  private async wasReset(fingerprint: string, address: string): Promise<boolean> {
    if (address === this.address) return false;
    await this.registry.lookup(address).catch(() => undefined);
    return this.registry.isResetRoot(fingerprint, address);
  }

  async syncGroup(g: Group) {
    try {
      const r = await g.sync();
      await this.onEvents(g, r.events);
      // Saving new messages here failed (IndexedDB full?): keyhold keeps them and hands them over again.
      const stuck = r.events.find((e) => e.type === 'delivery-failed');
      if (stuck) this.setGroupError(g.id, `New messages couldn't be saved in this browser (${stuck.waiting} waiting). Free up some storage space; nothing is lost.`);
      else this.clearGroupError(g.id);
      // Where the group is, for a new browser of ours (see ChatRecord.head). Kept with the record
      // and synced the next time it is saved anyway (a message, a read): no write of its own.
      const cp = g.checkpoint();
      const rec = this.records.get(g.id);
      if (cp && rec && !rec.ended && cp.i > (rec.head?.i ?? -1)) rec.head = cp;
    } catch (e) {
      // A changed log is reported (history-rewritten) only once a second read shows it too.
      if ((e as { code?: string })?.code !== 'rewrite_detected') this.setGroupError(g.id, this.noteError(e));
    }
    // Refused by GitHub (maybe only for a moment): try again later, less and less often. Only a
    // signed close or a removal we can read ends the room; until then it is "can't reach".
    if (this.isUnreachable(g)) {
      if (!this.lost.has(g.id)) this.lost.set(g.id, { next: Date.now() + LOST_RETRY_MS, delay: LOST_RETRY_MS, since: Date.now() });
    } else this.lost.delete(g.id);
    const end = this.toEnd.get(g.id);
    if (end) {
      this.toEnd.delete(g.id);
      await this.endRoom(g.id, end);
    }
    this.bump();
  }

  /**
   * Collect invitations: inbox notices (GitHub invitations not accepted yet) and repos of other
   * people we can already open. Both wait for the user to accept. Our own repos (another of our
   * devices made the chat) are joined right away. Then join the accepted ones.
   */
  async checkInvites(force = false): Promise<void> {
    // Collecting runs one at a time (Accept and the regular check overlapping would see the same
    // invitations twice). The joins run outside that queue, so Accept doesn't wait behind a new
    // browser catching up on other chats: each invitation is joined by one caller only (busy).
    const run = this.invitesQueue.then(() => this.collectInvites(force));
    this.invitesQueue = run.then(() => undefined, () => undefined);
    // The first look (done or failed) ends "Loading your chats": the joins after it show their own progress.
    void run.finally(() => {
      if (!this.invitesLooked) {
        this.invitesLooked = true;
        this.bump();
      }
    }).catch(() => undefined);
    await this.joinDue(await run);
  }
  private invitesLooked = false;
  /** Chats this browser has started adding since it opened (for the "3 of 8" count). */
  private catchUpSeen = new Set<string>();

  /** Still reading which chats this account has (synced chat list and invitations), at start-up. */
  loadingChats(): boolean {
    return this.phase === 'ready' && (!this.syncReady || !this.invitesLooked);
  }

  /** Chats from other browsers being added here: how many of those seen so far are done. */
  catchUpProgress(): { done: number; total: number } | undefined {
    const left = this.pendingInvites().filter((i) => i.mine && i.status !== 'invited');
    for (const i of left) this.catchUpSeen.add(i.key);
    if (!left.length) {
      this.catchUpSeen.clear();
      return undefined;
    }
    const total = this.catchUpSeen.size;
    return { done: total - left.length, total };
  }
  private invitesQueue: Promise<void> = Promise.resolve();

  /** Collect and join, for callers that already hold the queue. */
  private async checkInvitesNow(force: boolean) {
    await this.joinDue(await this.collectInvites(force));
  }

  /** Join these invitations, a few at a time, skipping any another caller has taken meanwhile. */
  private async joinDue(due: { inv: PendingInvite; attempts: number }[]) {
    if (!due.length) return;
    // Several chats at once: a new browser catching up on all of the account's chats did them one
    // after another, minutes each on a phone. Each join is for its own repo and group.
    await inParallel(due, async ({ inv, attempts }) => {
      if (inv.busy || inv.attempts !== attempts || this.invites.get(inv.key) !== inv) return;
      inv.busy = true;
      try {
        await this.joinOne(inv);
      } finally {
        inv.busy = false;
      }
    }, JOINS_AT_ONCE);
    this.bump();
  }

  private async collectInvites(force: boolean): Promise<{ inv: PendingInvite; attempts: number }[]> {
    const p = this.provider;
    const chat = this.chat!;
    const now = Date.now();
    const known = () => new Set([...chat.groups.values()].map((g) => g.space));
    let notices: Awaited<ReturnType<typeof p.inviteInbox.list>> = [];
    let listed = true;
    const live = this.inbox?.live ? this.inbox : undefined;
    if (live) {
      notices = [...live.invites.values()]
        .map((i) => ({ id: String(i.id), from: toAddress(i.from), pointer: String(i.id), expiresAt: Date.parse(i.expires_at), payload: i.note ? fromB64(i.note) : undefined }))
        .filter((n) => n.expiresAt > now);
    } else {
      try {
        notices = await p.inviteInbox.list();
      } catch (e) {
        listed = false;
        this.lastPollError = this.noteError(e);
      }
    }
    // A card whose notice left the inbox was answered on another of our browsers (accepted or
    // declined there) or expired: nothing is left to answer here. An accepted one here is kept
    // until its repo shows up.
    if (listed) {
      const ids = new Set(notices.map((n) => n.id));
      for (const [k, v] of this.invites) if (k.startsWith('notice:') && v.status === 'invited' && !v.busy && !ids.has(v.noticeId!)) this.invites.delete(k);
    }
    let have = known();
    // The inbox names who invited us but not the repo (the Worker keeps no repo names), so a
    // notice stands alone until it is accepted and the repo becomes visible.
    for (const n of notices) {
      const key = `notice:${n.id}`;
      if (this.invites.has(key)) continue;
      const created = n.expiresAt ? n.expiresAt - 7 * 24 * 3600_000 : now;
      const inv: PendingInvite = { key, from: n.from, status: 'invited', pointer: n.pointer, noticeId: n.id, since: now, created, attempts: 0, nextTry: 0 };
      this.invites.set(key, inv);
      if (n.payload) void this.openNote(inv, n);
      void this.checkInviter(inv);
    }
    for (const inv of [...this.invites.values()]) {
      if (inv.status !== 'invited') continue;
      // Another of our browsers joined this chat, and its synced chat list only arrived after the
      // repo scan saw the invitation: nobody needs to accept it here, just catch up.
      if (inv.space && [...this.records.values()].some((r) => r.space === inv.space && !r.ended && !r.purged)) {
        inv.status = 'joining';
        inv.mine = true;
        continue;
      }
      // Blocked people's invitations are turned down without asking.
      if (this.blocked.has(inv.from)) {
        await this.declineInvite(inv.key).catch(() => undefined);
        continue;
      }
      // Both of us started a DM at once (case 25): I asked to chat with them, so take theirs too.
      // Rule 2 then keeps one of the two rooms.
      if (!inv.space && this.ownPendingDm(inv.from)) await this.acceptInvite(inv.key, true).catch(() => undefined);
    }
    // Listing every repo the app can see costs a few requests: do it when asked, while something
    // is pending, or once a minute.
    const scanEvery = this.invites.size ? SPACE_SCAN_PENDING_MS : SPACE_SCAN_MS;
    if (force || now - this.lastSpaceScan >= scanEvery) {
      this.lastSpaceScan = now;
      have = known();
      // Rooms that ended for us (quit, removed, declined, deleted): not offered again by themselves,
      // but an invitation accepted since can be for one of them (invited back).
      const retired: string[] = [];
      // Chats this browser started that stopped part way (the tab closed, GitHub failed): finish them.
      for (const g of await chat.finishCreates().catch(() => [] as Group[])) await this.finishedCreate(g);
      for (const space of await p.channel.listSpaces()) {
        const liveRec = [...this.records.values()].some((r) => r.space === space && !r.ended && !r.purged);
        const g = [...chat.groups.values()].find((x) => x.space === space);
        // Our own repo that no chat here knows: being made here, a chat to catch up on, or left empty.
        if (!g && space.split('/')[0]!.toLowerCase() === this.login && ![...this.records.values()].some((r) => r.space === space) && !(await this.ownRepoInUse(space))) {
          const inv = this.invites.get(space);
          if (inv && inv.status !== 'invited' && !inv.busy) this.invites.delete(space);
          continue;
        }
        if (this.invites.has(space)) continue;
        if (g && !this.isUnreachable(g)) continue;
        if (g || (this.declined.has(space) && !liveRec) || [...this.records.values()].some((r) => r.space === space && r.ended)) {
          retired.push(space);
          continue;
        }
        const owner = space.split('/')[0]!.toLowerCase();
        const from = toAddress(owner);
        if (this.blocked.has(from)) continue;
        // Accepted here: an accepted notice from the same person is this repo. Our own repo means
        // another of our devices made the chat. Anything else was accepted outside this app
        // (on github.com), so it still waits for Accept here.
        // Also a chat another of our browsers already joined (from the synced chat list).
        const mine = owner === this.login.toLowerCase() || [...this.records.values()].some((r) => r.space === space && !r.ended && !r.purged);
        let accepted = mine;
        let details: PendingInvite['details'];
        let acceptedAt: number | undefined;
        let rekeyed: string | undefined;
        for (const [k, v] of this.invites) {
          if (k.startsWith('notice:') && v.status !== 'invited' && v.from === from) {
            this.invites.delete(k);
            this.activities.rekey(k, space);
            details = v.details;
            acceptedAt = v.acceptedAt;
            accepted = true;
            rekeyed = k;
            break;
          }
        }
        const inv: PendingInvite = { key: space, space, from, status: accepted ? 'joining' : 'invited', since: now, attempts: 0, nextTry: 0, mine, details, acceptedAt };
        this.invites.set(space, inv);
        if (rekeyed) {
          await this.keepAccepted(inv);
          await this.dropAccepted(rekeyed);
        }
        if (!accepted) void this.checkInviter(inv);
      }
      // Invited back: an invitation the person accepted that matched no other repo of that person
      // is for the room they had left. Only the accepted invitation brings it back, never the listing.
      for (const space of retired) {
        const from = toAddress(space.split('/')[0]!.toLowerCase());
        if (this.blocked.has(from)) continue;
        const n = [...this.invites].find(([k, v]) => k.startsWith('notice:') && v.status !== 'invited' && v.from === from);
        if (!n) continue;
        this.invites.delete(n[0]);
        this.activities.rekey(n[0], space);
        const back: PendingInvite = { key: space, space, from, status: 'joining', since: now, attempts: 0, nextTry: 0, details: n[1].details, acceptedAt: n[1].acceptedAt, rejoin: true };
        this.invites.set(space, back);
        await this.keepAccepted(back);
        await this.dropAccepted(n[0]);
      }
      // Accepted notices whose repo never showed up go away after a while (GitHub can list a
      // repo late; a withdrawn invitation's never comes).
      for (const [k, v] of this.invites) {
        if (!k.startsWith('notice:') || v.status === 'invited' || now - v.since <= ACCEPTED_KEPT_MS) continue;
        this.invites.delete(k);
        await this.dropAccepted(k);
      }
    }
    // A room GitHub refused us doesn't count as joined: being invited back is how access returns.
    have = new Set([...chat.groups.values()].filter((g) => g.active).map((g) => g.space));
    const due: { inv: PendingInvite; attempts: number }[] = [];
    for (const inv of [...this.invites.values()]) {
      if (inv.busy) continue; // being joined by another caller
      if (inv.space && have.has(inv.space)) {
        this.invites.delete(inv.key);
        await this.dropAccepted(inv.key);
        continue;
      }
      if (!inv.space || inv.dismissed || inv.status === 'invited') continue;
      if (!force && now < inv.nextTry) continue;
      due.push({ inv, attempts: inv.attempts });
    }
    return due;
  }

  /** Did the inviter reset their key since this account last talked to them? Shown on the card. */
  private async checkInviter(inv: PendingInvite) {
    if (inv.from === this.address) return;
    try {
      const r = await this.registry.lookup(inv.from);
      inv.keyReset = r.status === 'key-changed' || undefined;
      if (inv.keyReset) this.bump();
    } catch {
      /* the join checks the key again */
    }
  }

  /**
   * The person pressed Accept: that holds until the chat is joined, also over a reload. Without
   * it, a reload between Accept and the join showed the same invitation again, to accept twice.
   */
  private async keepAccepted(inv: PendingInvite) {
    const kept: KeptAccept = { key: inv.key, from: inv.from, at: inv.acceptedAt ?? Date.now(), ...(inv.space ? { space: inv.space } : {}), ...(inv.details ? { details: inv.details } : {}), ...(inv.rejoin ? { rejoin: true } : {}) };
    await this.db.put('kv', kept, `accepted:${inv.key}`).catch(() => undefined);
  }

  private async dropAccepted(key: string) {
    await this.db.del('kv', `accepted:${key}`).catch(() => undefined);
  }

  private async restoreAccepted() {
    for (const k of await this.db.keys('kv', 'accepted:')) {
      const a = await this.db.get<KeptAccept>('kv', k);
      // Once its repo is known, the accepted chat is tried for as long as the invitation could live.
      if (!a || typeof a.from !== 'string' || Date.now() - a.at > (a.space ? 7 * 24 * 3600_000 : ACCEPTED_KEPT_MS) || this.invites.has(a.key)) {
        await this.db.del('kv', k);
        continue;
      }
      this.invites.set(a.key, { key: a.key, from: a.from, status: 'joining', since: a.at, acceptedAt: a.at, attempts: 0, nextTry: 0, ...(a.space ? { space: a.space } : {}), ...(a.details ? { details: a.details } : {}), ...(a.rejoin ? { rejoin: true } : {}) });
    }
  }

  /** Join the chat of one accepted invitation (or one the account is already in). */
  private async joinOne(inv: PendingInvite) {
    const chat = this.chat!;
    const space = inv.space;
    if (!space) return;
    inv.status = 'joining';
    this.activities.stepFor(inv.key, JOIN_UNLOCK, space);
    this.bump();
    try {
      // A chat the account is already in: join only on the branch our other browsers are on.
      const checkpoint = inv.mine ? this.chatBySpace(space)?.head : undefined;
      const g = await chat.join(space, { ...(inv.acceptedAt !== undefined ? { acceptedAt: inv.acceptedAt } : {}), ...(checkpoint ? { checkpoint } : {}) });
      if (g) {
        const r = this.fill(g); // while the invitation (and its note) is still known
        this.invites.delete(inv.key);
        await this.dropAccepted(inv.key);
        if (r.ended || r.purged || inv.rejoin) {
          // Invited back: this join is newer than the end, on every browser of the account.
          r.ended = undefined;
          r.purged = undefined;
          r.rejoinedAt = Date.now();
          this.lost.delete(g.id);
          await this.saveRecord(r);
        }
        this.activities.stepFor(inv.key, JOIN_LOAD);
        const a = this.activities.forKey(inv.key);
        if (a && !a.ended) a.link = `/c/${encodeURIComponent(this.convoKey(r))}`;
        // Catching up on a chat the account was already in: its history stays in the other browsers.
        // "Already" means it existed before this browser was added, not some fixed age.
        // The chat's age comes from the synced chat list: on a new browser, wait for its first read
        // (a join can finish first, and the record then only knows "now").
        if (inv.mine && !r.joinedAt) await this.syncStarting;
        // Earlier messages already here from the history backup: nothing to say is elsewhere.
        if (inv.mine && !r.joinedAt && r.createdAt < (this.identity?.cert.issuedAt ?? Date.now()) && !(await this.db.lastMessage<MsgRecord>(r.groupId, (m) => m.kind !== 'system'))) {
          r.joinedAt = Date.now();
          await this.saveRecord(r);
        }
        await this.syncGroup(g);
        this.bump();
        return;
      }
      // No ticket for our identity yet: we asked the inviter's app for one. It answers the
      // next time it syncs, so try again soon, then back off.
      inv.status = 'waiting';
      inv.error = undefined;
    } catch (e) {
      // The group's keys are split and no admin settled it yet: its admin's app does that by itself.
      const unsafe = (e as { code?: string })?.code === 'unsafe_join';
      inv.status = unsafe ? 'unsafe' : 'error';
      inv.error = unsafe ? undefined : describeError(e);
    }
    inv.attempts++;
    inv.nextTry = Date.now() + Math.min(INVITE_RETRY_MS * 2 ** Math.min(inv.attempts - 1, 5), INVITE_RETRY_MAX_MS);
    this.bump();
  }

  /**
   * One of our repos no chat here knows: is it a chat (catch up on it), or is it a creation still
   * running here or left empty? An empty one is deleted after ORPHAN_MS, counted from when this
   * browser first saw it empty, so older leftovers go too.
   */
  private async ownRepoInUse(space: string): Promise<boolean> {
    let state: Awaited<ReturnType<Chat['inspectSpace']>>;
    try {
      state = await this.chat!.inspectSpace(space);
    } catch {
      return true; // can't tell now: treat it as before
    }
    const key = `orphan:${space}`;
    if (state === 'chat') {
      await this.db.del('kv', key);
      return true;
    }
    if (state === 'creating') return false;
    const since = await this.db.get<number>('kv', key);
    if (since === undefined) {
      await this.db.put('kv', Date.now(), key);
      return false;
    }
    if (Date.now() - since < ORPHAN_MS) return false;
    const r = await this.ghFetch(`${CONFIG.api}/repos/${space}`, { method: 'DELETE', headers: { Accept: 'application/vnd.github+json' } });
    if (r.status === 204 || r.status === 404) await this.db.del('kv', key);
    return false;
  }

  /** A creation finished by keyhold after it had stopped part way. */
  private async finishedCreate(g: Group) {
    const r = this.fill(g);
    // A DM whose invitation never went out has nobody to talk to: retire it quietly.
    if (this.isDm(g) && !r.invited.length && !g.members().some((m) => m.address !== this.address)) {
      await this.closeChat(g).catch(() => undefined);
      r.hidden = true;
      await this.saveRecord(r);
      return;
    }
    await this.syncGroup(g);
  }

  /** I invited them to a DM and they haven't joined yet. */
  private ownPendingDm(address: string) {
    return this.conversations().some((c) => c.dm && c.peer === address && c.live && this.isOwner(c.live) && !c.live.members().some((m) => m.address === address && !m.pending));
  }

  /** The user accepted: accept the GitHub invitation, then join the chat. */
  async acceptInvite(key: string, auto = false) {
    const inv = this.invites.get(key);
    if (!inv || inv.status !== 'invited') return;
    const p = this.provider;
    const from = loginFrom(inv.from);
    const plan = [...(inv.pointer ? ['Accepting the GitHub invitation', 'Finding the chat'] : []), JOIN_UNLOCK, JOIN_LOAD];
    const what = inv.details?.kind === 'group' ? (inv.details.name ? `Joining ${inv.details.name}` : 'Joining the group') : `Joining the chat with @${from}`;
    const acceptedAt = Date.now();
    await this.activities.run(what, plan, async (t) => {
      let gone = false;
      // The card said they reset their key: accepting is trusting the new one.
      if (inv.keyReset && !auto) await this.acceptKeyChange(inv.from);
      if (inv.pointer) {
        const id = inv.pointer.split('#').pop()!;
        const r = await this.ghFetch(`${CONFIG.api}/user/repository_invitations/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { Accept: 'application/vnd.github+json' } });
        // 404/410: withdrawn (the chat was closed), expired, or already accepted on another device.
        if (r.status === 404 || r.status === 410) gone = true;
        else if (r.status !== 204) throw new Error(`GitHub didn't accept the invitation (${r.status}).`);
        t.step('Finding the chat');
      }
      if (inv.noticeId) await p.inviteInbox.delete(inv.noticeId).catch(() => {});
      Object.assign(inv, { status: 'joining', pointer: undefined, noticeId: undefined, nextTry: 0, attempts: 0, since: Date.now(), acceptedAt, gone });
      if (!gone) await this.keepAccepted(inv);
      this.bump();
      // auto: called from inside the invite check, which already holds its queue.
      const look = () => (auto ? this.checkInvitesNow(true) : this.checkInvites(true));
      await look();
      // GitHub accepted, but doesn't list the chat's repo yet (it can lag a few seconds): keep
      // looking, so Accept ends with the chat open and not with nothing.
      for (const wait of FIND_CHAT_WAITS_MS) {
        if (gone || auto || this.invites.get(key) !== inv || inv.space) break;
        await sleep(wait);
        await look();
      }
      // Already accepted elsewhere shows up as a repo in that scan; if nothing did, it's gone.
      const still = [...this.invites.values()].find((i) => i === inv || (inv.space && i.key === inv.space)) ?? this.invites.get(key);
      // Taken by the app itself (both started a DM at once) and already retired, or a duplicate
      // room retired while another invitation from them waits (rule 2): nothing to say.
      const another = [...this.invites.values()].some((i) => i !== still && i.from === inv.from && i.status === 'invited') || (inv.details?.kind === 'dm' && !!this.liveDm(inv.from));
      if (still && gone && (auto || another)) {
        this.invites.delete(still.key);
        await this.dropAccepted(still.key);
      } else if (still && gone) {
        Object.assign(still, { status: 'error', error: `@${from} withdrew this invitation or closed the chat.` });
        throw new Error(still.error);
      } else if (still?.status === 'waiting') t.wait(`Waiting for @${from}'s app to let you in`);
      else if (still?.status === 'error') throw new Error(still.error ?? 'Could not join yet');
      else if (still?.status === 'unsafe') throw new Error(UNSAFE_JOIN);
      this.bump();
    }, { key, modal: !auto });
  }

  /** The user declined: turn down the GitHub invitation (or leave the repo) and forget the chat. */
  async declineInvite(key: string) {
    const inv = this.invites.get(key);
    if (!inv) return;
    const p = this.provider;
    if (inv.pointer) {
      const id = inv.pointer.split('#').pop()!;
      // The app's user token may not be allowed to decline; then the invitation simply expires
      // on GitHub after 7 days, and nothing joins since it was never accepted.
      const r = await this.ghFetch(`${CONFIG.api}/user/repository_invitations/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (![204, 404, 410, 403].includes(r.status)) throw new Error(`Couldn't decline the invitation on GitHub (${r.status}).`);
    } else if (inv.space) {
      // Already a collaborator (accepted on github.com): try to leave the repo. GitHub may not let
      // the app do that, so the chat is hidden here either way.
      await this.ghFetch(`${CONFIG.api}/repos/${inv.space}/collaborators/${encodeURIComponent(this.login)}`, { method: 'DELETE' }).catch(() => {});
    }
    if (inv.noticeId) await p.inviteInbox.delete(inv.noticeId).catch(() => {});
    // The inviter's group already encrypts to our devices (pre-keys): tell the inviter's app, so
    // it takes us out at once rather than at its next check. The notice names no chat (the
    // invitation doesn't tell us the repo): their app checks the chats where we are invited.
    const inviter = loginFrom(inv.from);
    if (inviter.toLowerCase() !== this.login.toLowerCase()) {
      await this.ghFetch(`${CONFIG.worker}/closures`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: inviter, tag: await this.declineTag() }),
      }).catch(() => undefined);
    }
    if (inv.space) {
      this.declined.add(inv.space);
      await this.db.put('kv', Date.now(), `declined:${inv.space}`);
      await this.syncDeclined(inv.space);
    }
    this.invites.delete(key);
    await this.dropAccepted(key);
    this.bump();
  }

  /** What this browser knows of a chat by its repo, e.g. from another browser's synced chat list. */
  chatBySpace(space: string): ChatRecord | undefined {
    return [...this.records.values()].find((r) => r.space === space && !r.purged);
  }

  /** Invitations that haven't turned into a chat yet, for the sidebar. */
  pendingInvites(): PendingInvite[] {
    return [...this.invites.values()].filter((i) => !i.dismissed).sort((a, b) => b.since - a.since);
  }

  async retryInvite(key: string) {
    const inv = this.invites.get(key);
    if (inv) inv.nextTry = 0;
    await this.checkInvites(true);
  }

  dismissInvite(key: string) {
    const inv = this.invites.get(key);
    if (inv) inv.dismissed = true;
    void this.dropAccepted(key);
    this.bump();
  }

  // ---- polling ----

  setActive(key: string | undefined) {
    this.activeConvo = key;
    const c = key ? this.convo(key) : undefined;
    if (c) {
      for (const r of c.rooms) {
        r.readTo = Math.max(r.readTo ?? 0, r.lastTs);
        if (r.unread) {
          r.unread = 0;
          void this.saveRecord(r);
        }
        this.lastCheck.delete(r.groupId);
      }
      this.kick?.();
      this.openKick?.();
    }
    this.bump();
  }

  /** Has anything been written to this chat's repo since we last looked? 304s are free. */
  private async headChanged(space: string): Promise<boolean> {
    const etag = this.etags.get(space);
    const r = await this.ghFetch(`${CONFIG.api}/repos/${space}/commits?per_page=1`, {
      headers: { Accept: 'application/vnd.github+json', ...(etag ? { 'If-None-Match': etag } : {}) },
    });
    if (r.status === 304) return false;
    if (r.status === 200) {
      const e = r.headers.get('etag');
      if (e) this.etags.set(space, e);
    }
    return true;
  }

  /**
   * Run every check now instead of when its timer comes due, and resolve once that full sync step
   * has finished. The schedule is untouched otherwise.
   */
  async syncNow(opts: { listInFull?: boolean } = {}): Promise<void> {
    // Locked: only the look for "something new", the chat list read again too.
    if (this.phase === 'locked' && !this.stopped) {
      this.lockedListed = 0;
      return this.lockedStep();
    }
    if (this.stopped || !this.chat) return;
    await this.syncStarting;
    if (this.stopped) return;
    this.lastInvites = 0;
    this.lastClosures = 0;
    this.lastPull = 0;
    this.lastFullPull = 0;
    this.lastFlush = 0;
    this.histAll = true;
    if (this.ownKeyMismatch !== undefined) this.lastOwnCheck = -Infinity; // its second read is due now
    this.lastCheck.clear();
    // listInFull: false runs only the change checks, as most timed steps do (tests use it to see
    // what the app does between its full listings).
    if (opts.listInFull !== false) this.lastFullSync.clear();
    this.lastSpaceScan = 0;
    for (const inv of this.invites.values()) inv.nextTry = 0;
    for (const l of this.lost.values()) l.next = 0;
    // Asked for now: a rate-limit pause only holds back the timed steps.
    this.rateLimitedUntil = 0;
    return new Promise<void>((resolve) => {
      this.afterTick.push(resolve);
      this.kick?.();
    });
  }

  private loopRun = 0;
  private async loop() {
    // A chat reopened after a stop (install came back) starts a new loop; an older one ends.
    const run = ++this.loopRun;
    void this.openChatLoop(run);
    while (!this.stopped && run === this.loopRun) {
      if (this.lockIfIdle()) break;
      const waiting = this.afterTick.splice(0);
      const started = Date.now();
      try {
        await this.tick();
        // A muted chat's new room (a DM started again) joins the lock screen's quiet list.
        if (this.mutes.size) await this.saveQuiet().catch(() => undefined);
        this.lastPollError = undefined;
        // Caught up once: from now on a message from someone else is news. Not after a step that
        // had no connection (opened offline): what the first good one catches up on was there before.
        this.settled = true;
      } catch (e) {
        if (!isNetworkError(e)) this.settled = true;
        this.lastPollError = this.noteError(e);
        this.bump();
      }
      // A whole step ran since the start or the last wake: caught up (or failed, which the dot shows
      // instead). The start-up read of the synced store counts by itself (loadingChats), so a step
      // that ends just before it doesn't leave the dot waiting for the next one.
      if (this.catchingUp && started >= this.wokeAt) {
        this.catchingUp = false;
        this.bump();
      }
      for (const done of waiting) done();
      // Someone asked for another step while this one ran: run it now, don't wait for the timer.
      if (this.afterTick.length) continue;
      await new Promise<void>((resolve) => {
        if (this.stopped) return resolve(); // stopped during the step: end now, not after the timer
        const t = setTimeout(resolve, LOOP_MS);
        this.kick = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }

  /** Chat checks under way, so the two lanes never check one chat twice at once. */
  private checking = new Map<string, Promise<void>>();

  /** Is this chat's change check due? */
  private groupDue(g: Group, now: number, hidden: boolean) {
    if (this.checking.has(g.id)) return true; // under way: waiting for it is waiting for its result
    const rec = this.records.get(g.id);
    // Recently busy chats, and chats waiting for someone to join, are checked more often.
    const warm = rec && (now - rec.lastTs < 2 * 60_000 || this.pending(g).length > 0);
    const every = hidden ? HIDDEN_POLL_MS : this.onScreen(g.id) ? ACTIVE_POLL_MS : warm ? WARM_POLL_MS : IDLE_POLL_MS;
    return now - (this.lastCheck.get(g.id) ?? 0) >= every;
  }

  /** Check one chat for changes, and sync it when there are some (or its fallback is due). */
  private checkGroup(g: Group, now: number, hidden: boolean): Promise<void> {
    const cur = this.checking.get(g.id);
    if (cur) return cur;
    const run = this.checkGroupNow(g, now, hidden).finally(() => this.checking.delete(g.id));
    this.checking.set(g.id, run);
    return run;
  }

  private async checkGroupNow(g: Group, now: number, hidden: boolean) {
    try {
      this.lastCheck.set(g.id, Date.now());
      const rec = this.records.get(g.id);
      const warm = rec && (now - rec.lastTs < 2 * 60_000 || this.pending(g).length > 0);
      // The check asks GitHub which files were added since the last look (one request). Its
      // answer can lag behind a push, and a list of changes is easier to get wrong than a
      // listing, so the chat's folders are also listed in full every little while: often for
      // the open chat and busy chats, now and then for the rest.
      const fallback = hidden ? FULL_SYNC_HIDDEN_MS : this.onScreen(g.id) ? FULL_SYNC_ACTIVE_MS : warm ? FULL_SYNC_WARM_MS : FULL_SYNC_IDLE_MS;
      // A chat whose last sync failed gets a full one again (not more often than an open chat's),
      // so its warning clears once GitHub answers, even if nothing new arrived meanwhile.
      const retry = this.groupErrors.has(g.id) ? (hidden ? HIDDEN_POLL_MS : FULL_SYNC_ACTIVE_MS) : fallback;
      const full = now - (this.lastFullSync.get(g.id) ?? 0) >= retry;
      const changed = await this.provider.changes.check(g.space);
      if (full) {
        this.lastFullSync.set(g.id, Date.now());
        this.provider.changes.relist(g.space);
      }
      if (changed || full) await this.syncGroup(g);
    } catch (e) {
      this.setGroupError(g.id, this.noteError(e));
    }
  }

  /**
   * The chat on screen, on its own: checked every few seconds whatever the main step is busy
   * with (other chats, invitations, the synced store), so new messages show up quickly.
   */
  private async openChatLoop(run: number) {
    while (!this.stopped && run === this.loopRun) {
      await new Promise<void>((resolve) => {
        this.openKick = resolve;
        setTimeout(resolve, LOOP_MS);
      });
      this.openKick = undefined;
      if (!this.chat || this.stopped || run !== this.loopRun) continue;
      if (this.lockIfIdle()) break;
      const now = Date.now();
      if (now < this.rateLimitedUntil || document.visibilityState === 'hidden') continue;
      const open = [...this.chat.groups.values()].filter((g) => g.active && this.onScreen(g.id) && this.groupDue(g, now, false));
      for (const g of open) await this.checkGroup(g, now, false);
    }
  }
  private openKick?: () => void;

  /** Check the chat on screen now, without waiting for its timer or for the main sync step. */
  checkOpenChatNow() {
    if (!this.chat) return;
    for (const g of this.chat.groups.values()) if (this.onScreen(g.id)) this.lastCheck.delete(g.id);
    this.openKick?.();
  }

  private async tick() {
    if (!this.chat) return;
    const now = Date.now();
    // GitHub asked us to slow down: nothing goes out until the pause is over.
    if (now < this.rateLimitedUntil) return;
    const hidden = document.visibilityState === 'hidden';
    // The parts below don't depend on each other, so they run side by side: a step then takes as
    // long as its longest part, not their sum. One after another, catching up after a reload was
    // some twenty round trips in a row (most of a minute on a slow connection).
    const parts: Promise<unknown>[] = [];
    parts.push((async () => {
      if (now - this.lastInvites > (hidden ? HIDDEN_POLL_MS : this.invites.size ? INVITE_PENDING_POLL_MS : INVITE_POLL_MS)) {
        this.lastInvites = now;
        await this.checkInvites();
      }
      if (now - this.lastClosures > (hidden ? HIDDEN_POLL_MS : INVITE_POLL_MS)) {
        this.lastClosures = now;
        await this.checkClosures().catch(() => undefined);
      }
      await this.resolveDuplicates().catch(() => undefined);
    })());
    parts.push(this.checkOwnKey());
    // The chat on screen: has someone it waits for declined without the chat saying so?
    const open = this.activeConvo && !hidden ? this.convo(this.activeConvo)?.live : undefined;
    if (open) parts.push(this.checkInvited(open).catch(() => undefined));
    parts.push(this.syncPersonal(now, hidden));
    if (now - this.lastBlobPrune > BLOB_PRUNE_MS) void this.pruneBlobs();
    const due: Group[] = [];
    const lost: Group[] = [];
    for (const g of [...this.chat.groups.values()]) {
      if (!g.active) {
        // Refused by GitHub, maybe only for a moment: check again with a growing wait (also after
        // a reload, when it is tried at once). The sync clears it once GitHub answers.
        if (!this.isUnreachable(g)) continue;
        const l = this.lost.get(g.id);
        if (l && now < l.next) continue;
        lost.push(g);
        continue;
      }
      // The chat on screen also has its own lane (openChatLoop), so a busy step doesn't hold it up.
      if (this.groupDue(g, now, hidden)) due.push(g);
    }
    // Several at once: one at a time, a phone spent most of a step waiting on round trips.
    parts.push(inParallel(due, (g) => this.checkGroup(g, now, hidden), CHECKS_AT_ONCE));
    parts.push(inParallel(lost, async (g) => {
      const l = this.lost.get(g.id);
      await this.syncGroup(g);
      const again = this.lost.get(g.id);
      if (again) {
        again.delay = l ? Math.min(l.delay * 2, LOST_RETRY_MAX_MS) : LOST_RETRY_MS;
        again.next = Date.now() + again.delay;
      }
    }, CHECKS_AT_ONCE));
    // Every part runs to its end before the step is over (the next step must not overlap it); the
    // first failure is then the step's.
    const failed = (await Promise.allSettled(parts)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
    if (this.stopped) return;
    // Keep this browser's pre-key published and fresh (accounts from before pre-keys get one
    // here). Only after a first full round, so invitations accepted elsewhere were joined first:
    // a retired key is pruned for good.
    if (this.syncReady && this.rounds++ > 0 && now - this.lastPreKey > PREKEY_CHECK_MS) {
      this.lastPreKey = now;
      await this.chat.refreshPreKey().catch((e) => (this.lastPollError = describeError(e)));
    }
  }

  /** Write queued changes soon after they happen; read other browsers' when the home repo changed. */
  private async syncPersonal(now: number, hidden: boolean) {
    if (!this.syncReady) return;
    const p = this.personal;
    if (!p || !this.syncSetUp) {
      // The start-up read failed (offline?), maybe after the store opened: try again now and then.
      if (this.hasSyncKey && now - this.lastPull > PERSONAL_PULL_MS) {
        this.lastPull = now;
        await this.startSync().then(() => (this.syncError = undefined), (e) => (this.syncError = describeError(e)));
      }
      return;
    }
    try {
      const pullDue = async () => {
        if (now - this.lastPull <= (hidden ? HIDDEN_POLL_MS : PERSONAL_PULL_MS)) return;
        this.lastPull = now;
        // GitHub's change check can lag a minute, so read anyway every half minute.
        if ((await this.headChanged(`${this.login}/${this.homeRepo}`)) || now - this.lastFullPull > PERSONAL_FULL_PULL_MS) {
          this.lastFullPull = now;
          await this.pull();
        }
      };
      // Backup due: read first, so what another browser of ours backed up meanwhile isn't
      // written again. Otherwise write first, then read, as before (one round trip less to wait on).
      const backupDue = this.histAll || [...this.histQueue.values()].some((q) => q.due <= now);
      if (backupDue) await pullDue();
      await this.drainHistory();
      if (p.pending && now - this.lastFlush > PERSONAL_FLUSH_MS) {
        this.lastFlush = now;
        await this.flushPersonal();
      }
      if (!backupDue) await pullDue();
      this.syncError = undefined;
    } catch (e) {
      this.syncError = this.noteError(e);
    }
  }

  /** Closure notices from the Worker: how an offline member learns a chat was closed. */
  private async checkClosures() {
    let closures: { id: string; from: string; tag: string; at: string }[];
    if (this.inbox?.live) closures = [...this.inbox.closures.values()];
    else {
      const r = await this.ghFetch(`${CONFIG.worker}/closures`);
      if (r.status !== 200) return;
      ({ closures } = (await r.json()) as { closures: typeof closures });
    }
    if (!closures.length) return;
    const tags = new Map<string, ChatRecord>();
    const removals = new Map<string, ChatRecord>();
    for (const rec of this.records.values()) {
      if (rec.ended) continue;
      tags.set(await this.closureTag(rec.groupId), rec);
      removals.set(await this.removalTag(rec.groupId), rec);
    }
    const declineTag = await this.declineTag();
    for (const n of closures) {
      if (n.tag === declineTag) {
        // Someone turned down an invitation from us: in the chats we own where they are invited
        // and not in yet, check GitHub now, which takes their devices out of the encryption if
        // the invitation is really gone. Anyone could send this; it only makes that check sooner.
        if (!this.handledDeclines.has(n.id)) {
          this.handledDeclines.add(n.id);
          const who = toAddress(n.from.toLowerCase());
          for (const g of this.chat!.groups.values()) {
            if (!g.active || !this.isOwner(g) || !g.members().some((m) => m.address === who && m.pending)) continue;
            await g.reconcileChannel(true).catch(() => undefined);
            await this.syncGroup(g).catch(() => undefined);
          }
        }
        await this.ghFetch(`${CONFIG.worker}/closures/${n.id}`, { method: 'DELETE' }).catch(() => undefined);
        continue;
      }
      const from = toAddress(n.from.toLowerCase());
      const at = Date.parse(n.at) || Date.now();
      const removal = removals.get(n.tag);
      if (removal) {
        // Believe it only from an admin of the group as this browser last knew it, only while the
        // room is closed to us (a room we can still read tells us itself), and not from before a rejoin.
        const g = this.chat!.groups.get(removal.groupId);
        const admin = !!g && g.members().some((m) => m.address === from && m.admin);
        if (admin && (!g!.active || this.isUnreachable(g)) && at > (removal.rejoinedAt ?? 0)) await this.endRoom(removal.groupId, { how: 'removed', by: from, at });
        continue;
      }
      const rec = tags.get(n.tag);
      // Believe it only from the room's owner.
      if (rec && rec.space?.split('/')[0]?.toLowerCase() === n.from.toLowerCase()) await this.endRoom(rec.groupId, { how: 'closed', by: from, at });
      // An invitation from them sent before the close was for the closed room.
      for (const [k, inv] of this.invites) {
        if (inv.from === from && inv.status === 'invited' && !inv.space && (inv.created ?? 0) <= at) {
          this.invites.delete(k);
          if (inv.noticeId) await this.provider.inviteInbox.delete(inv.noticeId).catch(() => undefined);
        }
      }
    }
    this.bump();
  }

  /**
   * Rule 2: two live DM rooms with the same person (both pressed "new chat" at once). Both apps
   * pick the room owned by the lower GitHub user id; the owner of the other one closes it.
   */
  private async resolveDuplicates() {
    for (const c of this.conversations()) {
      if (!c.dm || !c.live) continue;
      let active = c.rooms.map((r) => this.chat!.groups.get(r.groupId)).filter((g): g is Group => !!g && g.active);
      if (active.length < 2) {
        await this.rescueRetired(c);
        continue;
      }
      const owners = await Promise.all(active.map((g) => this.userId(g.space.split('/')[0]!)));
      if (owners.some((o) => o === undefined)) continue;
      // Decide on fresh state: "who joined which room" changes as browsers catch up, and two
      // browsers of the owner deciding on different views would retire both rooms.
      if (active.some((g) => g !== this.winner(active) && this.isOwner(g))) {
        for (const g of active) await this.syncGroup(g);
        active = active.filter((g) => g.active);
        if (active.length < 2) continue;
      }
      const win = this.winner(active);
      // What this browser wrote only in the room that goes must not be lost: copy it over first.
      for (const g of active) if (g !== win) await this.moveOwn(g.id, win);
      for (const g of active) if (g !== win && this.isOwner(g)) await this.closeChat(g, 'moved');
    }
  }

  /**
   * The other side retired a duplicate room before this browser noticed there were two (it only
   * sees it closed, or can't reach it any more): copy over what this browser wrote there. Only for a
   * room that ended while the live room already existed, so an old chat's history never moves.
   */
  private async rescueRetired(c: Convo) {
    const liveRec = this.records.get(c.live!.id);
    if (!liveRec) return;
    for (const r of c.rooms) {
      if (r.groupId === c.live!.id || r.purged) continue;
      const lostSince = this.lost.get(r.groupId)?.since;
      const endAt = r.ended && (r.ended.how === 'moved' || r.ended.how === 'closed') ? r.ended.at : lostSince;
      if (endAt === undefined || liveRec.createdAt > endAt) continue;
      await this.moveOwn(r.groupId, c.live!);
    }
  }

  /**
   * Rule 2: send this device's texts from a retired room again in the room that stays, once each.
   * The copy names the original, so apps that have the original (the sender's other browsers, and
   * the peer if it read the old room) don't show it twice. Files can't move: their data lives in
   * the old repo.
   */
  private async moveOwn(fromId: string, to: Group) {
    const me = this.identity?.deviceId;
    if (!me || !to.active) return;
    for (const m of await this.messages(fromId)) {
      if (m.kind !== 'text' || m.deleted || m.movedTo || m.fromDevice !== me || m.body === undefined) continue;
      try {
        const sent = await to.send({ t: 'text', body: m.body, moved: m.movedFrom ?? m.id } as AppContent);
        await this.put({ ...m, movedTo: sent.id });
      } catch (e) {
        this.dropUnsent(to, e);
        return; // next sync step tries again
      }
    }
  }

  /**
   * Start no new work. Resolves true once the work already running (a send, a commit, a sync step
   * waiting on GitHub) has finished, false if it didn't within the time limit.
   */
  stop(): Promise<boolean> {
    if (!this.stopped || !this.quiescing) {
      this.stopped = true;
      globalThis.removeEventListener?.('online', this.onWake);
      document.removeEventListener('visibilitychange', this.onWake);
      this.inbox?.stop();
      this.kick?.();
      this.lockedKick?.();
      this.quiescing = this.gate.idle(this.looping);
    }
    return this.quiescing;
  }

  /**
   * Another tab takes over: stop, let the running work finish, then never call GitHub or write
   * IndexedDB again. Resolves when the other tab may start (false: work was cut off at the time limit).
   */
  async handOver(): Promise<boolean> {
    const clean = await this.stop();
    this.gate.fence();
    this.db?.close();
    return clean;
  }

  // ---- people ----

  /**
   * Everyone this account talks to, for the Contacts screen: people with a DM, members of its
   * groups, and anyone whose key it remembers (synced).
   */
  people(): Person[] {
    const by = new Map<string, Person>();
    const get = (address: string) => {
      let p = by.get(address);
      if (!p) {
        p = { address, login: loginFrom(address), groups: [], blocked: this.blocked.has(address), firstSeen: this.contacts.firstSeen(address) };
        by.set(address, p);
      }
      return p;
    };
    for (const c of this.conversations()) {
      if (c.dm) {
        if (c.peer && (!get(c.peer).dm || c.live)) get(c.peer).dm = c;
      } else {
        const g = c.live ?? c.current;
        for (const m of g?.members() ?? []) if (m.address !== this.address) get(m.address).groups.push(c);
      }
    }
    for (const a of this.contacts.addresses()) if (a !== this.address) get(a);
    by.delete(this.address);
    return [...by.values()].sort((x, y) => x.login.localeCompare(y.login));
  }

  /**
   * The root key this account trusts for an address: its pin (this browser's, else the synced
   * one), or what the directory serves on first contact (which pins it).
   */
  async trustedKey(address: string): Promise<string | undefined> {
    if (address === this.address) return this.identity?.fingerprint;
    const pinned = this.contacts.pinned(address);
    if (pinned) return pinned;
    try {
      const r = await this.registry.lookup(address);
      return r.status === 'none' ? undefined : r.status === 'key-changed' ? r.pinned.fingerprint : r.view.fingerprint;
    } catch {
      return undefined;
    }
  }

  /** A member whose key in the chat differs from the one this account trusts for their address. */
  keyMismatch(m: { address: string; fingerprint: string }): boolean {
    const want = m.address === this.address ? this.identity?.fingerprint : this.contacts.pinned(m.address);
    return !!want && want !== m.fingerprint;
  }

  /** Their directory against the key this account trusts for them (cached until something changes). */
  peer(address: string, refresh = false): Promise<PeerInfo> {
    if (refresh) this.peers.delete(address);
    let p = this.peers.get(address);
    if (!p) {
      p = this.lookupPeer(address);
      this.peers.set(address, p);
    }
    return p;
  }

  /**
   * This browser trusts one key for them and the account's other browsers another, and the
   * other one is what they publish now: a person accepted it there (Invite again, or Accept on
   * their invitation), so it holds here too. Returns the lookup to go by.
   */
  private async settle(address: string, r: LookupResult): Promise<LookupResult> {
    if (r.status !== 'key-changed' || !this.contacts.conflict(address) || this.contacts.syncedKey(address) !== r.view.fingerprint) return r;
    await this.contacts.adoptSynced(address);
    this.peers.delete(address);
    return this.registry.lookup(address);
  }

  private async lookupPeer(address: string): Promise<PeerInfo> {
    try {
      const r = await this.settle(address, await this.registry.lookup(address));
      if (r.status === 'none') return { address, status: 'none' };
      // This browser pinned the key they publish before it read what the account remembers,
      // which is another key: the same warning as a change on GitHub.
      const status = r.status === 'ok' && this.contacts.conflict(address) ? 'key-changed' : r.status;
      return { address, status, fingerprint: r.view.fingerprint, firstSeen: this.contacts.firstSeen(address) };
    } catch (e) {
      return { address, status: 'error', error: describeError(e) };
    }
  }

  /**
   * A person chose to trust the key they publish now (Invite again, or Accept on an invitation
   * from someone who reset): in this browser and, through sync, all of them.
   */
  async acceptKeyChange(address: string) {
    const r = await this.settle(address, await this.registry.lookup(address));
    if (r.status === 'key-changed' || (r.status === 'ok' && this.contacts.conflict(address))) {
      this.contacts.willAccept(address);
      await this.registry.acceptKeyChange(address, r.view);
    }
    await this.flushPersonal().catch(() => undefined);
    this.peers.delete(address);
    this.bump();
  }
}

export { sleep };

/** The response with its body already read, so a call counts as running until its answer is in. */
async function readFully(r: Response): Promise<Response> {
  const empty = [101, 204, 205, 304].includes(r.status);
  const body = empty ? null : await r.arrayBuffer();
  return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
}

/** Kinds that show as a bubble of their own while sending (not a moved copy, which the app re-sends itself). */
function isBubble(m: AppMessage): boolean {
  return (m.t === 'text' && typeof (m as { moved?: unknown }).moved !== 'string') || m.t === 'attachment';
}

/** Is this saved message the one this bubble sent? */
function sameContent(item: Sending, m: AppMessage): boolean {
  if (!isBubble(m)) return false;
  if (item.file) return m.t === 'attachment' && m.file.name === item.file.name && m.file.size === item.file.size && (m.caption ?? undefined) === (item.caption ?? undefined);
  return m.t === 'text' && m.body === (item.body ?? '');
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
