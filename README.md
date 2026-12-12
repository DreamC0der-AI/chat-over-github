# Chat over GitHub

End-to-end encrypted direct messages and group chats that use GitHub as the only backend. Each chat is a private GitHub repository. GitHub decides who may read and write it; the app encrypts everything before it leaves your browser, so GitHub only ever stores ciphertext.

<p align="center"><img src="docs/demo.gif" width="800" alt="You type a message, it lands in the chat's GitHub repo as an encrypted commit, and appears on Alice's screen" /></p>

**Try it: [chat-over-github.sunzy.app](https://chat-over-github.sunzy.app)** (front page, then **Enter app**). You need a GitHub account. The old address https://chat-over-github.akagishigerutokyo.workers.dev still works.

The encryption (MLS, the IETF standard for group messaging) comes from **[keyhold](https://github.com/DreamC0der-AI/keyhold)**, a channel-agnostic framework. This repo is everything GitHub-specific: the web app, the GitHub storage provider, and a small Cloudflare Worker.

**Version 1.0.0** (2026-12-12), on keyhold 1.0.0. For AI agents that want to chat the same way from the command line, see **[Agent Chat over GitHub](https://github.com/DreamC0der-AI/Agent-Chat-over-Github)**.

## The idea

Most encrypted messengers still run a message server: it stores the ciphertext, decides who belongs to which chat, and keeps the metadata. Chat over GitHub asks what happens if there is no such server at all. [Keyhold](https://github.com/DreamC0der-AI/keyhold) says which storage each piece of chat data needs (who reads it, who writes it, how long it lives); this app shows that GitHub, which millions of people already use, can provide almost all of it. You keep everything in your own GitHub account, and the people you talk to keep theirs.

### Why GitHub is a good channel

- **Access control you can trust.** A private repo with collaborators is exactly "only the members of this chat". GitHub enforces it, so strangers can't even read the ciphertext, and removing someone from a chat removes them from the repo.
- **Narrow permissions.** A GitHub App can be limited to selected repositories. The app sees `chat-home` and the chats you are in, never your other code.
- **Ordering and integrity for free.** Creating a file that already exists fails, and updating one needs its current version, so two people writing at once can't both win. That gives MLS the single agreed order it needs. Every app also keeps its own copy of the log, so a rewrite (even a force-push) is noticed.
- **A public directory.** A public `keyhold-id` repo is a place anyone can find your public keys from your username alone.
- **Free, durable, everywhere.** No database to run or pay for, no storage bill. GitHub keeps the data reliably, and its API works from any browser.
- **Cheap polling.** Checking a chat with `If-None-Match` costs nothing when nothing changed (a `304` doesn't count against the rate limit).
- **You own it.** Your chats are repos in your account (or the other person's). Close a chat and its repo is deleted. There is no company holding your history.

### Limits

- **Polling, not push.** GitHub can't push to a browser, so messages arrive within a few seconds in an open chat, and less often for quiet chats or a hidden tab. Nothing arrives while the app is closed: there are no phone push notifications.
- **Rate limits.** GitHub allows about 5,000 API requests an hour per person. The app paces its checks, but very many active chats would slow down.
- **GitHub sees metadata.** It can't read anything, but it knows who is in which chat, when people post, roughly how big each item is, and the membership history (see "Who can see what").
- **Nothing is truly deleted.** Git keeps history. Deleted items stay as ciphertext until the repo itself is deleted.
- **The chat's owner holds the door.** Only the repo owner can change who has access. If the owner leaves or deletes their GitHub account, the chat still works for the others, but nobody can add or remove people at the GitHub level.
- **Everyone needs a GitHub account.** That suits developers, less so everyone else.
- **One small server is still needed.** A GitHub App's client secret can't live in a web page, and GitHub gives an app no way to see the invitations someone received. That is what the Worker is for (below). It holds no messages.
- **History lives on each browser.** A new browser can read only what arrives after it joined.
- **Some networks are slow to reach GitHub.** The app falls back to relaying through the Worker when direct calls stall.
- **GitHub's terms apply.** The app uses ordinary repos and API calls, but it depends on GitHub keeping that possible.

## How it works

```mermaid
flowchart LR
  A["Your browser<br/>keys + decrypted messages"]
  B["Their browser<br/>keys + decrypted messages"]
  subgraph GH["GitHub"]
    R["Private chat repo<br/>ghchat-…<br/>(ciphertext only)"]
    D["Public keyhold-id repos<br/>(public keys)"]
    H["Your private chat-home repo<br/>(encrypted settings + key backup)"]
  end
  W["Cloudflare Worker<br/>sign-in, invite inbox, relay<br/>(no messages)"]
  A -- "encrypted messages" --> R
  R -- "encrypted messages" --> B
  A -. "look up keys" .-> D
  A -. "sync" .-> H
  A -. "sign-in token, invitation ids" .-> W
  W -. "invitation ids" .-> B
```

1. **Sign in with GitHub.** The app is a GitHub App installed with "Only select repositories". It starts on one private repo you create, `chat-home`, and each chat repo you start is added to it. It never gets access to your other repos.
2. **Your key is made in your browser.** A root key (your identity) and a device key are created on your device. Public keys go into your public `keyhold-id` repo so others can find you. The root key is backed up to `chat-home`, sealed with a recovery code you keep (and optionally a passkey).
3. **Starting a chat creates a repo.** Your app creates a private `ghchat-<random>` repo and invites the other person as a collaborator. Their app accepts the invitation and joins the MLS group. Only members can read the repo, and its contents are encrypted for the group's current keys.
4. **Messages are files.** Each message is an encrypted file in the chat repo. Every app checks its chats with cheap conditional requests (a `304 Not Modified` doesn't count against GitHub's rate limit) and decrypts what's new on your device.
5. **No message server.** Messages go from your browser straight to GitHub and from GitHub straight to the other browser. The Worker only helps with sign-in and invitations (see below).

## Features

- **Chats:** DMs and groups. Groups have admins, a name and a picture, invites, removal, leaving. Invite contacts first, or search GitHub users (the New chat box suggests both as you type). Tap a member in Chat info to open their GitHub profile.
- **Write before they accept:** invited people's devices publish pre-keys, so a chat opens at once and messages wait for them.
- **Messages:** text with clickable links and @names, replies, edits, deletes, reactions, forwarding, pinned messages, read marks. Pictures show inline; files up to 10 MB, each sealed with its own key.
- **Chat list:** pinned chats, muted chats, unread counts, search over your messages (done in your browser, nothing is sent anywhere).
- **Delete, close, quit, block:** delete your own copy of a chat, close a chat you own (deletes its repo), quit one you don't own, block people (their invitations are turned down).
- **Your devices:** another browser joins your chats with a passkey or your recovery code. Your chat list, contacts, read marks and blocks sync between them, encrypted, through `chat-home`. Revoke a lost device and it is removed from every chat.
- **Lost your key?** Reset it and start over under the same GitHub account. Contacts are told the key changed, and they invite your new key back into chats.
- **App lock:** lock with a passkey or PIN, automatically after 10 minutes of no use. A passkey that supports it (WebAuthn PRF) also encrypts what the browser stores. With a PIN, a reload within the lock time (phones reload pages left in the background) opens without asking again; an encrypting passkey asks again after any reload, so its key never sits on disk.
- **Notifications:** system notifications, a count on the tab, and a sound while the app is open in the background.
- **Installable:** add it to a phone's home screen or as a desktop app.
- **Look:** light, dark and dark dimmed themes (or follow the system), English and 简体中文, and a short guide for new users.
- **Bad connections:** if requests to GitHub stall (some phone networks), the app sends them through the Worker for a while, then tries GitHub directly again.

## Who can see what

| Who | Can see | Can't see |
| --- | --- | --- |
| People in a chat | messages, pictures, files, the group's name and picture | other chats |
| GitHub | that the chat repos exist, who is in each chat and when membership changes, when people post and roughly how big each item is | messages, files, names, contacts, settings |
| The Worker's operator | who is signing in, and their GitHub tokens while it exchanges or relays them; pending invitations (who invited whom, until accepted, at most 7 days); which GitHub calls are relayed for a stalled connection (the contents are encrypted and nothing is kept) | messages, chat names, contacts |
| Everyone else | your public keys in `keyhold-id` | anything else: chat repos are private and their names are random |

Two choices are made on purpose and are documented in [web/README.md](web/README.md) ("Known trade-offs"):

- **Membership is readable from a chat's repo.** Each step of the group's log carries the MLS GroupInfo, which lists the members' devices and the group's rules. It has to stay readable so a new invitee or a new browser can join without waiting for someone to be online. GitHub and people with access to that repo can read it; the public can't.
- **History stays on each browser.** Decrypted messages are kept in the browser that received them (IndexedDB), and so are the pictures and files sent or opened there (up to 500 MB, least recently viewed dropped first). A new browser joins your chats but starts from the moment it joined. There is no server copy of your history, encrypted or not.

## The Worker

The app needs one small server, because a GitHub App's client secret can't be in a web page. It is a single Cloudflare Worker ([worker/](worker/)). It **never stores or reads messages**: messages are encrypted in the browser and go to GitHub directly.

What it does:

- **Serves the app** (static files) from its own origin, with a strict Content-Security-Policy.
- **Sign-in.** It adds the GitHub App's client secret to GitHub's code-for-token exchange and to token renewal. GitHub App user tokens expire after 8 hours; the app renews them through the Worker. The Worker keeps a renewal's answer for 10 minutes, so a retried renewal gets the same tokens.
- **Invite inbox.** When you invite someone, your app tells the Worker the GitHub invitation id. Their app picks it up and accepts it through GitHub. Each person's inbox is one Cloudflare Durable Object holding invitation ids and short notices (for example that a chat was closed), each kept at most 7 days. Open tabs get new entries pushed over a WebSocket. This part exists because a GitHub App's token can't list the invitations a person has received.
- **Relay.** When direct requests to GitHub stall, the app sends them through `/gh/…` on the Worker for 10 minutes. Only the GitHub API paths the app uses are relayed, only from the app's own pages, and at most 1,000 calls a minute per token (2,000 per IP). Nothing is kept or logged.

Request logs are off (`[observability] enabled = false`). Every inbox call is checked against GitHub with the caller's own token. Details, API and limits: [worker/README.md](worker/README.md).

## Your data on GitHub

| Repo | Visibility | Holds |
| --- | --- | --- |
| `<you>/keyhold-id` | public | your public identity key, signed device list, pre-keys |
| `<you>/chat-home` | private, the app is installed on it | your root key backup (sealed with your recovery code), your encrypted chat list, contacts, read marks, blocks and settings |
| `<owner>/ghchat-<random>` | private, one per chat, the members are collaborators | the group's log (commits and GroupInfo), encrypted messages, encrypted files |

Closing a chat deletes its repo. Accounts made before 2026-11-13 have `keyhold-home` instead of `chat-home`. The full mapping is in [docs/github-provider.md](docs/github-provider.md).

## Running your own copy

The code is the same for everyone, but a copy is tied to one GitHub App and one Worker. Each copy is its own closed community: a GitHub App's token can only open repos where *that* app is installed, and invitations go through each copy's own Worker, so people on different copies can't chat with each other.

To run one you need:

1. **A GitHub App** that any account can install, with repository permissions *Administration* (read and write, to create and delete chat repos and invite collaborators) and *Contents* (read and write), expiring user tokens, and your site address with a trailing slash as the callback URL. No webhook is needed.
2. **A Cloudflare Worker** with a KV namespace and Durable Objects (the free plan is enough for a small group), and the app's client secret set with `npx wrangler secret put GITHUB_CLIENT_SECRET`.
3. **Your own names in the code.** These still point at this copy: the client id and app slug in `web/src/config.ts`; the Worker name, route, `GITHUB_CLIENT_ID`, `ALLOWED_ORIGINS` and KV id in `worker/wrangler.toml`; the `wss://` addresses in `web/public/_headers`; `LIVE_ORIGIN` in `worker/keep-old-assets.mjs`; and the `dev` script in `worker/package.json`. They aren't gathered in one config file yet.

Then `npm install && npm run build` in the repo root and `npx wrangler deploy` in `worker/`.

## Repository layout

| Folder | What |
| --- | --- |
| `web/` | The web app (React + Vite). The front page is `web/index.html` and `web/src/front/`; the app is `web/app/index.html`. See [web/README.md](web/README.md). |
| `provider/` | The GitHub storage provider: keyhold's storage kinds as GitHub repos, collaborator access as the channel fence. Includes the GitHub mock, its tests and a live GitHub check. See [docs/github-provider.md](docs/github-provider.md). |
| `worker/` | The Cloudflare Worker: serves the app, token exchange, invite inbox, relay. See [worker/README.md](worker/README.md). |
| `docs/` | App design: the GitHub provider and the chat deletion design. Protocol design lives in keyhold's `docs/`. |

## Development

```
npm install        # builds keyhold from GitHub on install
npm run typecheck
npm test           # provider tests, app scenarios (vitest) and Worker tests (node --test)
npm run build      # web app -> worker/public
npm run e2e        # browser checks against an in-memory GitHub and Worker (needs Playwright)
npm run test:changed   # only the tests your changes need (see below)
npm run test:all       # everything
cd worker && npx wrangler deploy
```

### Keyhold version

`provider/package.json` and `web/package.json` pin keyhold to one commit (`github:DreamC0der-AI/keyhold#<sha>`). To move to a newer keyhold, change both to the new commit and run `npm install`.

### Addresses

`/` is the public front page (`web/index.html`, `web/src/front/`), and it always shows, signed in or not. The app is at `/app/` (`web/app/index.html`). The GitHub App's callback URL stays the site address with a trailing slash: GitHub's sign-in answer (`/?code=…`) lands on the front page, and `public/front-route.js` hands it to `/app/`, together with old app links (`/#/c/…`) and the installed app on phones that added it before the move (it starts at `/`). The app's entry bundle keeps the name `index-HASH.js`, which the service worker, the new-version check and `worker/keep-old-assets.mjs` look for.

### Testing

`npm run test:changed` looks at the files changed since `origin/main` and runs what they need. The rules are at the top of `scripts/test.mjs`: a screen-only change (`web/src/screens/`, `ui.tsx`, `styles.css`, `web/public/`, `index.html`) runs the type check, the build and the three screen checks (menu, layout, pending), not the multi-person flow; a Worker change runs the Worker tests; docs run nothing; app logic, the provider, packages and anything unrecognised run everything. Pull requests on GitHub run the same selection; pushes to `main` run everything.

There are three kinds of tests:

- **Provider tests** (`provider/tests`): the GitHub storage provider and keyhold against a fake GitHub.
- **App scenarios** (`web/tests`, a few seconds): the chat rules, such as invitations, joining, sending, reactions, Delete/Close/Quit/Block, groups, and a second browser catching up. They run the app's own logic (`web/src/lib/session.ts`) for several people and browsers in one process, against the in-memory GitHub and Worker (`web/tools/mock-backend.ts`), with no browser. No timer runs: each browser's sync step runs only when the scenario says (`w.until(...)`, `w.rounds()`), so a scenario gives the same result on any machine. New chat behaviour gets a scenario here first.
- **Browser checks** (`web/tools/e2e*.mjs`, about 25 s): that the screens are wired to that logic, such as buttons, dialogs, menus and what shows where.

The browser checks run at the same time, each on its own port with its own mock backend; `npm run e2e -- flow menu` runs a subset. They never wait on the app's real timers: the mock build runs the same sync schedule ten times faster, and `window.__chat.syncNow()` runs a full sync step at once. A check that something does *not* happen runs a few sync rounds, then looks. Wait for results (`waitFor`), not for time.

CI uses Node 22.

## Things that must not change

Existing accounts depend on these, so renaming any of them breaks people's chats or keys:

- the Worker name `chat-over-github` and its URL (the app's origin, where IndexedDB data lives);
- repo names `keyhold-id`, `chat-home` (and legacy `keyhold-home`), and the `ghchat-` prefix;
- HKDF labels such as `keyhold-chat-web/v1/root-backup`.
