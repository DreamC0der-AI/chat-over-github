// Chat over GitHub: the only backend.
//
//   POST   /oauth/token          exchange an OAuth code or refresh token (needs the client secret)
//   GET    /inbox                WebSocket: the caller's inbox pushes invitations and closure notices
//   POST   /invites              inviter registers a GitHub repo invitation for the invitee
//   GET    /invites              invitee lists pending invitations addressed to them
//   DELETE /invites/:id          invitee (or inviter) removes an entry after accept/decline
//   POST   /closures             a chat's owner tells a member the chat was closed
//   GET    /closures             a member lists closure notices addressed to them
//   DELETE /closures/:id         the member removes a notice once their app has seen it
//   *      /gh/...               relay: the same call to the GitHub API (see relayGitHub)
//
// Every inbox call carries the caller's GitHub user access token (Authorization: Bearer ...,
// or for the WebSocket, which browsers can't give headers, the subprotocol "bearer.<token>").
// The Worker checks identity with GitHub on each call and checks that an invitation really
// exists before storing it, so nobody can plant or read someone else's entries.
//
// Each user's inbox is one Durable Object (named by their GitHub user id) with its own SQLite
// tables:
//   invites:  {id, from, from_id, created_at, expires_at, note?}   expires with GitHub's 7-day invitation;
//             note is an opaque blob the inviter's app sealed for the invitee's devices
//   closures: {id, from, from_id, tag, at}                    lives 7 days
// No repo names, no messages. The tag of a closure is an opaque hash the members' apps derive
// from the chat; the Worker can't link it to a repo. The sender is whoever's token made the
// call; the members' apps check the sender owns the chat before believing a notice.
// Open app tabs hold a hibernating WebSocket to their inbox, so an idle tab costs nothing and
// new entries arrive at once instead of by polling.
//
// Until 2026-11-17 the inbox lived in Workers KV (binding INVITES); everything left there expired
// by 2026-11-24, so nothing is copied from it any more.
//
// The same KV namespace keeps each token refresh's answer for 10 minutes ("rt:" keys), sealed
// with the refresh token that asked for it plus a random retry key the app sends with it and
// keeps until the new tokens are saved. GitHub spends a refresh token on first use, so an
// answer lost on the way back (the computer went to sleep mid-request) would sign the person
// out; asking again with the same refresh token and retry key now gets the same answer. Someone
// who only has the old (spent) refresh token gets nothing: the lookup key and the seal both need
// the retry key, which never leaves the app's storage except in that one request. The key is a
// hash, so the Worker can't read the value at rest. A refresh without a retry key (apps from
// before it) is passed to GitHub and nothing is kept: anyone holding just the spent refresh token
// must not be able to collect the new tokens.
// Nothing is logged.
//
// The relay (/gh/...) is for phones whose own connection to api.github.com stalls (seen in
// mainland China, where this domain works): the app sends a GitHub call here only for a while
// after its direct calls hang. It passes the caller's GitHub token and the call through and keeps
// nothing. Messages stay end-to-end encrypted; the Worker sees what GitHub sees (which repos,
// when, sizes). Only GitHub API paths the app uses are relayed, only with a token, only from the
// app's own pages (Origin), and at most so many calls a minute per token and per IP.
//
// Abuse limits (all within the free plan): request bodies over 16 KB are refused (413); each
// inbox holds at most 50 entries per sender and 500 in all of each kind (429 beyond); and the
// Workers rate limiting bindings (wrangler.toml [[ratelimits]]) cap OAuth calls per IP and
// invite/closure posts per user, and relayed calls per IP and per token (429). Without those bindings (old config) no rate limit applies.

import { DurableObject } from "cloudflare:workers";

const GH_API_DEFAULT = "https://api.github.com";
const GH_WEB_DEFAULT = "https://github.com";
const INVITE_LIFETIME_S = 7 * 24 * 3600; // GitHub repository invitations expire after 7 days
const MIN_TTL_S = 60; // don't file an invitation that is about to expire
const WS_PROTOCOL = "inbox.v1";
const MAX_BODY_BYTES = 16 * 1024; // the largest real body is an invite with an 8 KB note
// Per inbox and kind (invites, closures): entries from one sender, and entries in all.
const CAP_PER_SENDER = 50;
const CAP_TOTAL = 500;
/** How long one socket may stay open before the app must show a current token again. */
const SOCKET_LIFE_MS = 3600 * 1000;
let GH_API = GH_API_DEFAULT;
let GH_WEB = GH_WEB_DEFAULT;

export default {
  async fetch(request, env) {
    // Tests point these at a fake GitHub.
    GH_API = env.GH_API || GH_API_DEFAULT;
    GH_WEB = env.GH_WEB || GH_WEB_DEFAULT;
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const path = new URL(request.url).pathname.replace(/\/+$/, "");
      // A WebSocket upgrade's response can't take extra headers, so it skips the CORS step.
      if (path === "/inbox" && request.method === "GET") return await openInbox(request, env);
      if (path.startsWith("/gh/")) {
        const res = await relayGitHub(request, env);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        return res;
      }
      const res = await route(request, env);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof HttpError ? e.message : "internal error";
      return json({ error: message }, status, cors);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const m = request.method;

  if (m === "POST" && path.startsWith("/oauth/")) await rateLimit(env.OAUTH_LIMIT, `ip:${request.headers.get("CF-Connecting-IP") || "unknown"}`);
  if (m === "POST" && path === "/oauth/token") return oauthToken(request, env);
  if (m === "POST" && path === "/invites") return createInvite(request, env);
  if (m === "GET" && path === "/invites") return listInvites(request, env);
  const del = path.match(/^\/invites\/(\d+)$/);
  if (m === "DELETE" && del) return deleteInvite(request, env, del[1]);
  if (m === "POST" && path === "/closures") return createClosure(request, env);
  if (m === "GET" && path === "/closures") return listClosures(request, env);
  const delc = path.match(/^\/closures\/(\d+:[0-9a-f]{32})$/);
  if (m === "DELETE" && delc) return deleteClosure(request, env, delc[1]);
  throw new HttpError(404, "not found");
}

// ---------- GitHub relay ----------

/** GitHub API paths the app calls (anything else is refused, so this isn't an open proxy). */
const RELAY_PATHS = /^\/(repos\/[^/]+\/[^/]+(\/.*)?|user|user\/(installations|repos|repository_invitations)(\/.*)?|users\/[^/]+(\/.*)?|search\/users)$/;
const RELAY_METHODS = ["GET", "PUT", "POST", "PATCH", "DELETE"];
const RELAY_REQUEST_HEADERS = ["Authorization", "Accept", "Content-Type", "If-None-Match", "X-GitHub-Api-Version"];
const RELAY_RESPONSE_HEADERS = ["Content-Type", "ETag", "Link", "Location", "Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset", "X-RateLimit-Used", "X-RateLimit-Resource"];

async function relayGitHub(request, env) {
  const url = new URL(request.url);
  const ghPath = url.pathname.slice(3);
  if (!RELAY_PATHS.test(ghPath) || ghPath.includes("/../") || ghPath.includes("//")) throw new HttpError(404, "not relayed");
  if (!RELAY_METHODS.includes(request.method)) throw new HttpError(405, "method not allowed");
  const auth = request.headers.get("Authorization") || "";
  if (!/^Bearer \S+$/.test(auth)) throw new HttpError(401, "token required");
  // Only the app's own pages: a browser sends Origin on every cross-site call, so another site
  // can't use its visitors' browsers as a GitHub proxy. (The app's own same-origin GETs carry none.)
  const origin = request.headers.get("Origin");
  if (origin && !allowedOrigins(env).includes(origin)) throw new HttpError(403, "origin not allowed");
  // Caps, so nobody can spend the free plan's daily requests through it: per token (a hash of it,
  // never the token) and per IP. The app's own use is far below both.
  await rateLimit(env.RELAY_LIMIT, `relay-ip:${request.headers.get("CF-Connecting-IP") || "unknown"}`);
  await rateLimit(env.RELAY_TOKEN_LIMIT, `relay-token:${await sha256Hex(auth)}`);
  const headers = { "User-Agent": "chat-over-github-relay" };
  for (const h of RELAY_REQUEST_HEADERS) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  const res = await fetch(GH_API + ghPath + url.search, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "DELETE" ? undefined : request.body,
    redirect: "manual",
  });
  const out = { "Cache-Control": "no-store" };
  for (const h of RELAY_RESPONSE_HEADERS) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  return new Response(res.status === 204 || res.status === 304 ? null : res.body, { status: res.status, headers: out });
}

// ---------- OAuth ----------

async function oauthToken(request, env) {
  const body = await readJson(request);
  const params = { client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET };
  if (typeof body.code === "string") {
    params.code = body.code;
    if (typeof body.redirect_uri === "string") params.redirect_uri = body.redirect_uri;
    if (typeof body.code_verifier === "string") params.code_verifier = body.code_verifier;
  } else if (typeof body.refresh_token === "string") {
    const retryKey = body.retry_key;
    if (retryKey !== undefined && (typeof retryKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(retryKey))) throw new HttpError(400, "retry_key must be 16-128 base64url characters");
    return refreshToken(body.refresh_token, retryKey, params, env);
  } else {
    throw new HttpError(400, "code or refresh_token required");
  }
  return ghLogin("/login/oauth/access_token", params);
}

const REFRESH_RETRY_TTL_S = 600;

async function refreshToken(rt, retryKey, params, env) {
  // No retry key: no kept answer (see the header).
  const kv = retryKey ? env.INVITES : undefined;
  const { id, key } = await refreshSeal(rt, retryKey);
  if (kv) {
    const sealed = await kv.get(`rt:${id}`, "arrayBuffer").catch(() => null);
    if (sealed) {
      const text = await unseal(key, sealed).catch(() => null);
      if (text) return jsonText(text, 200);
    }
  }
  const res = await fetch(GH_WEB + "/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ ...params, grant_type: "refresh_token", refresh_token: rt }),
  });
  const text = await res.text();
  if (kv && res.ok) {
    let ok = false;
    try {
      ok = !!JSON.parse(text).access_token;
    } catch {}
    if (ok) await kv.put(`rt:${id}`, await seal(key, text), { expirationTtl: REFRESH_RETRY_TTL_S }).catch(() => undefined);
  }
  return jsonText(text, res.status);
}

/**
 * A lookup id and an AES key, both derived from the refresh token and the app's retry key (the
 * Worker stores neither). Without a retry key (old apps) they come from the refresh token alone,
 * which can never collide with a keyed id: the salt differs.
 */
async function refreshSeal(rt, retryKey) {
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(rt), "HKDF", false, ["deriveBits", "deriveKey"]);
  const salt = retryKey ? new TextEncoder().encode(`retry-key:${retryKey}`) : new Uint8Array(0);
  const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode(info) });
  const idBits = await crypto.subtle.deriveBits(hkdf("chat-over-github refresh retry id"), raw, 256);
  const key = await crypto.subtle.deriveKey(hkdf("chat-over-github refresh retry key"), raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return { id: [...new Uint8Array(idBits)].map((b) => b.toString(16).padStart(2, "0")).join(""), key };
}

async function seal(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

async function unseal(key, buf) {
  const b = new Uint8Array(buf);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, key, b.slice(12));
  return new TextDecoder().decode(pt);
}

function jsonText(text, status) {
  return new Response(text, { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

async function ghLogin(path, params) {
  const res = await fetch(GH_WEB + path, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// ---------- Invite inbox ----------

/** The inbox Durable Object of one GitHub user. */
const inbox = (env, userId) => env.INBOX.get(env.INBOX.idFromName(String(userId)));

async function openInbox(request, env) {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") throw new HttpError(426, "WebSocket required");
  // Only our own pages may open a socket (a socket isn't covered by CORS).
  const origin = request.headers.get("Origin");
  if (origin && !allowedOrigins(env).includes(origin)) throw new HttpError(403, "origin not allowed");
  const offered = (request.headers.get("Sec-WebSocket-Protocol") || "").split(",").map((s) => s.trim());
  const fromProtocol = offered.find((p) => p.startsWith("bearer."));
  const token = fromProtocol ? fromProtocol.slice(7) : bearer(request);
  const me = await ghUser(token);
  const forward = new Request(request);
  forward.headers.set("X-Inbox-User", String(me.id));
  if (offered.includes(WS_PROTOCOL)) forward.headers.set("X-Inbox-Protocol", WS_PROTOCOL);
  else forward.headers.delete("X-Inbox-Protocol");
  return inbox(env, me.id).fetch(forward);
}

async function createInvite(request, env) {
  const token = bearer(request);
  const body = await readJson(request);
  const inviteId = Number(body.invite_id);
  const repo = typeof body.repo === "string" ? body.repo : "";
  if (!Number.isSafeInteger(inviteId) || inviteId <= 0) throw new HttpError(400, "invite_id required");
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo)) throw new HttpError(400, "repo required");
  // Optional note sealed to the invitee's devices by the inviter's app. Opaque here: only its size is checked.
  const note = body.note === undefined ? undefined : body.note;
  if (note !== undefined && (typeof note !== "string" || !/^[A-Za-z0-9+/=]{1,8192}$/.test(note))) throw new HttpError(400, "note must be base64, at most 8192 characters");

  const me = await ghUser(token);
  await rateLimit(env.INBOX_POST_LIMIT, `invite:${me.id}`);
  // The repo must belong to the caller, and the invitation must exist on it.
  const invites = await ghGet(
    token,
    `/repos/${encodeURIComponent(me.login)}/${encodeURIComponent(repo)}/invitations?per_page=100`,
  );
  const inv = Array.isArray(invites) ? invites.find((i) => i.id === inviteId) : undefined;
  if (!inv) throw new HttpError(404, "invitation not found on your repository");
  if (inv.expired) throw new HttpError(410, "invitation expired; re-invite");
  if (!inv.invitee || typeof inv.invitee.id !== "number") throw new HttpError(422, "invitation has no invitee");

  const created = Date.parse(inv.created_at) || Date.now();
  const expiresAt = created + INVITE_LIFETIME_S * 1000;
  if (expiresAt - Date.now() < MIN_TTL_S * 1000) throw new HttpError(410, "invitation about to expire; re-invite");

  const entry = {
    id: inviteId,
    from: me.login,
    from_id: me.id,
    created_at: new Date(created).toISOString(),
    expires_at: new Date(expiresAt).toISOString(),
    ...(note ? { note } : {}),
  };
  if (!(await inbox(env, inv.invitee.id).addInvite(inv.invitee.id, entry))) throw new HttpError(429, "the invitee's inbox is full; try again later");
  return json({ ok: true, invitee_id: inv.invitee.id, expires_at: entry.expires_at }, 201);
}

async function listInvites(request, env) {
  const me = await ghUser(bearer(request));
  return json({ invites: await inbox(env, me.id).listInvites(me.id) });
}

async function deleteInvite(request, env, idStr) {
  const me = await ghUser(bearer(request));
  const inviteId = Number(idStr);
  // Invitee removes their own entry.
  if (await inbox(env, me.id).removeInvite(me.id, inviteId)) return json({ ok: true });
  // Inviter may withdraw: the invitee id must be given and the entry must be from the caller.
  const url = new URL(request.url);
  const inviteeId = Number(url.searchParams.get("invitee_id"));
  if (Number.isSafeInteger(inviteeId) && inviteeId > 0 && inviteeId !== me.id) {
    if (await inbox(env, inviteeId).removeInvite(inviteeId, inviteId, me.id)) return json({ ok: true });
  }
  throw new HttpError(404, "not found");
}

// ---------- Closure notices ----------

async function createClosure(request, env) {
  const token = bearer(request);
  const body = await readJson(request);
  const to = typeof body.to === "string" ? body.to : "";
  const tag = typeof body.tag === "string" ? body.tag : "";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(to)) throw new HttpError(400, "to required");
  if (!/^[0-9a-f]{32}$/.test(tag)) throw new HttpError(400, "tag required");
  const me = await ghUser(token);
  await rateLimit(env.INBOX_POST_LIMIT, `closure:${me.id}`);
  const target = await ghGetUser(token, to);
  if (target.id === me.id) throw new HttpError(400, "cannot notify yourself");
  const at = new Date().toISOString();
  // One notice per sender and chat: posting again just refreshes it.
  const entry = { id: `${me.id}:${tag}`, from: me.login, from_id: me.id, tag, at };
  if (!(await inbox(env, target.id).addClosure(target.id, entry))) throw new HttpError(429, "the member's inbox is full; try again later");
  return json({ ok: true }, 201);
}

async function listClosures(request, env) {
  const me = await ghUser(bearer(request));
  return json({ closures: await inbox(env, me.id).listClosures(me.id) });
}

async function deleteClosure(request, env, id) {
  const me = await ghUser(bearer(request));
  await inbox(env, me.id).removeClosure(me.id, id);
  return json({ ok: true });
}

// ---------- The inbox Durable Object ----------

/**
 * One user's inbox. Every method takes the owner's user id (the object is named by it), which
 * the first call stores.
 *
 * Pushed to open sockets, as JSON text:
 *   {type:"snapshot", invites:[...], closures:[...]}   right after connecting
 *   {type:"invite", invite} / {type:"invite-removed", id}
 *   {type:"closure", closure} / {type:"closure-removed", id}
 * The socket answers the text "ping" with "pong" without waking the object.
 * A socket is closed (code 4001) an hour after it opened: the token it was opened with is only
 * checked then, so the app reconnects with its current one. Nobody whose token stopped working
 * keeps getting pushes for long.
 */
export class Inbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS invites (id INTEGER PRIMARY KEY, body TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS closures (id TEXT PRIMARY KEY, body TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ready = false;
  }

  // ---- RPC from the Worker ----

  /** False (and nothing stored) when the inbox has no room for another entry from this sender. */
  async addInvite(userId, entry) {
    await this.open(userId);
    if (!this.hasRoom("invites", entry.id, entry.from_id)) return false;
    const expires = Date.parse(entry.expires_at);
    this.sql.exec("INSERT OR REPLACE INTO invites (id, body, expires) VALUES (?, ?, ?)", entry.id, JSON.stringify(entry), expires);
    await this.wakeAt(expires);
    this.push({ type: "invite", invite: entry });
    return true;
  }

  async listInvites(userId) {
    await this.open(userId);
    return this.rows("invites");
  }

  /** Removes an invite; with fromId, only one that caller sent. True if one was removed. */
  async removeInvite(userId, id, fromId) {
    await this.open(userId);
    const row = this.sql.exec("SELECT body FROM invites WHERE id = ?", id).toArray()[0];
    if (!row) return false;
    if (fromId !== undefined && JSON.parse(row.body).from_id !== fromId) return false;
    this.sql.exec("DELETE FROM invites WHERE id = ?", id);
    this.push({ type: "invite-removed", id });
    return true;
  }

  /** False (and nothing stored) when the inbox has no room for another entry from this sender. */
  async addClosure(userId, entry) {
    await this.open(userId);
    if (!this.hasRoom("closures", entry.id, entry.from_id)) return false;
    const expires = Date.now() + INVITE_LIFETIME_S * 1000;
    this.sql.exec("INSERT OR REPLACE INTO closures (id, body, expires) VALUES (?, ?, ?)", entry.id, JSON.stringify(entry), expires);
    await this.wakeAt(expires);
    this.push({ type: "closure", closure: entry });
    return true;
  }

  async listClosures(userId) {
    await this.open(userId);
    return this.rows("closures");
  }

  async removeClosure(userId, id) {
    await this.open(userId);
    const n = this.sql.exec("DELETE FROM closures WHERE id = ?", id).rowsWritten;
    if (n) this.push({ type: "closure-removed", id });
  }

  // ---- WebSocket ----

  async fetch(request) {
    const userId = Number(request.headers.get("X-Inbox-User"));
    if (!Number.isSafeInteger(userId) || userId <= 0) return new Response("bad request", { status: 400 });
    await this.open(userId);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const until = Date.now() + SOCKET_LIFE_MS;
    server.serializeAttachment({ until });
    await this.wakeAt(until);
    server.send(JSON.stringify({ type: "snapshot", invites: this.rows("invites"), closures: this.rows("closures") }));
    const protocol = request.headers.get("X-Inbox-Protocol");
    return new Response(null, { status: 101, webSocket: client, headers: protocol ? { "Sec-WebSocket-Protocol": protocol } : {} });
  }

  async webSocketMessage(ws, message) {
    // Anything but the automatic ping: send a fresh snapshot.
    if (message === "sync") ws.send(JSON.stringify({ type: "snapshot", invites: this.rows("invites"), closures: this.rows("closures") }));
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError() {}

  // ---- expiry ----

  async alarm() {
    const now = Date.now();
    for (const table of ["invites", "closures"]) {
      const gone = this.sql.exec(`SELECT id FROM ${table} WHERE expires <= ?`, now).toArray();
      if (!gone.length) continue;
      this.sql.exec(`DELETE FROM ${table} WHERE expires <= ?`, now);
      for (const { id } of gone) this.push({ type: table === "invites" ? "invite-removed" : "closure-removed", id });
    }
    let next = this.sql
      .exec("SELECT MIN(e) AS e FROM (SELECT MIN(expires) AS e FROM invites UNION ALL SELECT MIN(expires) AS e FROM closures)")
      .toArray()[0]?.e;
    // Sockets past their hour: closed, and the app connects again with its current token.
    for (const ws of this.ctx.getWebSockets()) {
      const until = ws.deserializeAttachment()?.until ?? 0;
      if (until <= now) {
        try {
          ws.close(4001, "renew");
        } catch {
          // already closing
        }
      } else if (!next || until < next) next = until;
    }
    if (next) await this.ctx.storage.setAlarm(next);
  }

  // ---- helpers ----

  /**
   * Whether an entry may be stored: replacing one that is there always may; a new one only while
   * the sender has fewer than CAP_PER_SENDER live entries here and the table fewer than CAP_TOTAL.
   * Without this anyone could fill anyone's inbox (and the free plan's daily writes).
   */
  hasRoom(table, id, fromId) {
    if (this.sql.exec(`SELECT 1 FROM ${table} WHERE id = ?`, id).toArray().length) return true;
    const c = this.sql
      .exec(`SELECT COUNT(*) AS n, COALESCE(SUM(json_extract(body, '$.from_id') = ?), 0) AS mine FROM ${table} WHERE expires > ?`, fromId, Date.now())
      .toArray()[0];
    return c.n < CAP_TOTAL && c.mine < CAP_PER_SENDER;
  }

  /** Unexpired entries of a table, oldest first. */
  rows(table) {
    return this.sql
      .exec(`SELECT body FROM ${table} WHERE expires > ? ORDER BY expires`, Date.now())
      .toArray()
      .map((r) => JSON.parse(r.body));
  }

  push(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // closing
      }
    }
  }

  /** Make sure the alarm fires by the given time, to drop expired entries. */
  async wakeAt(t) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > t) await this.ctx.storage.setAlarm(t);
  }

  /** First use: remember whose inbox this is. */
  async open(userId) {
    if (this.ready) return;
    const owner = this.sql.exec("SELECT v FROM meta WHERE k = 'owner'").toArray()[0]?.v;
    if (owner !== undefined && owner !== String(userId)) throw new Error("inbox owner mismatch");
    if (owner === undefined) this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('owner', ?)", String(userId));
    this.ready = true;
  }
}

async function ghGetUser(token, login) {
  const res = await fetch(`${GH_API}/users/${encodeURIComponent(login)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "chat-over-github-worker",
    },
  });
  if (res.status === 404) throw new HttpError(404, "no such user");
  if (!res.ok) throw new HttpError(502, `github error ${res.status}`);
  const u = await res.json();
  if (!u || typeof u.id !== "number") throw new HttpError(404, "no such user");
  return { id: u.id, login: u.login };
}

// ---------- GitHub helpers ----------

/**
 * Who a token belongs to. Answers are kept a minute in this Worker instance (by a hash of the
 * token, never the token), so a burst of inbox calls doesn't spend one of the person's GitHub
 * requests each. A revoked token is refused at most a minute late.
 */
const USER_CACHE_MS = 60_000;
const userCache = new Map();
async function sha256Hex(text) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ghUser(token) {
  const key = await sha256Hex(token);
  const hit = userCache.get(key);
  if (hit && hit.at > Date.now() - USER_CACHE_MS) return hit.user;
  const u = await ghGet(token, "/user", "invalid token");
  if (!u || typeof u.id !== "number") throw new HttpError(401, "invalid token");
  const user = { id: u.id, login: u.login };
  if (userCache.size >= 1000) userCache.clear();
  userCache.set(key, { user, at: Date.now() });
  return user;
}

/** A GitHub rate limit answer (403 or 429 with the limit's headers), as a 429 of ours. */
function rateLimited(res) {
  if (res.status === 429) return true;
  return res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
}

async function ghGet(token, path, notFound = "invitation not found on your repository") {
  const res = await fetch(GH_API + path, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "chat-over-github-worker",
    },
  });
  if (res.status === 401) throw new HttpError(401, "invalid token");
  if (rateLimited(res)) throw new HttpError(429, "GitHub rate limit reached; try again in a few minutes");
  if (res.status === 403 || res.status === 404) throw new HttpError(404, notFound);
  if (!res.ok) throw new HttpError(502, `github error ${res.status}`);
  return res.json();
}

// ---------- utils ----------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function bearer(request) {
  const h = request.headers.get("Authorization") || "";
  const m = h.match(/^Bearer\s+(\S+)$/i);
  if (!m) throw new HttpError(401, "missing bearer token");
  return m[1];
}

/** The JSON body, refusing anything over MAX_BODY_BYTES (by Content-Length, and while reading). */
async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length"));
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, "body too large");
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    buf.set(c, at);
    at += c.byteLength;
  }
  try {
    const v = JSON.parse(new TextDecoder().decode(buf));
    return v && typeof v === "object" ? v : {};
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

/** One hit on a Workers rate limiting binding; 429 when over. No binding (old config): no limit. */
async function rateLimit(limiter, key) {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, "too many requests; try again in a minute");
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

const allowedOrigins = (env) => (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).includes(origin)) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, If-None-Match, X-GitHub-Api-Version",
    "Access-Control-Expose-Headers": RELAY_RESPONSE_HEADERS.join(", "),
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
