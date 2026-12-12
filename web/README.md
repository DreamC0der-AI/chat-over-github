# Chat over GitHub: web app

End-to-end encrypted 1:1 and group chat in the browser, with GitHub as the only backend. Built on `keyhold/chat` (MLS) and the GitHub provider in `../provider`. Live at https://chat-over-github.sunzy.app (old address https://chat-over-github.akagishigerutokyo.workers.dev still works), served by the chat-over-github Worker (static assets), which also does the OAuth exchange, the invite inbox and the relay for stalled GitHub connections.

## What it does

- Sign in with the GitHub App (web flow with PKCE; device flow is off). Tokens refresh through the Worker.
- Checks the app is installed on the account ("Only select repositories"). New accounts create a private `chat-home` repo first and install the app on that repo only.
- Identity setup: a root key made in the browser, a device key certified by it, public keys and pre-keys in `<login>/keyhold-id`, the root key backed up to `<login>/chat-home` (older accounts: `keyhold-home`) sealed with a recovery code, and optionally a passkey. Another browser joins with the passkey or the recovery code. A lost code and passkey can be replaced by a key reset.
- Chats list (pinned, muted, unread counts), DMs and groups (`ghchat-<random>` private repos), invites through the Worker inbox (pushed over a WebSocket), Accept/Decline, contacts and GitHub user search.
- Text with links and @names, replies, edits, forwarding, pinned messages, pictures inline and files up to 10 MB (sealed per file), reactions, delete, read marks, message search in this browser.
- Groups: name and picture, members, invite and remove (admins), leave. Delete chat, Close chat (owner, deletes the repo), Quit (non-owner), Block.
- Chat list, contacts, read marks, blocks and declined invitations sync across browsers through `chat-home`, encrypted.
- Devices list and revoke (needs the recovery code), app lock (passkey or PIN), notifications, install as an app, themes, English and 简体中文, a new-user guide, sign out, forget this browser, reset identity.

Decrypted messages, and the pictures and files sent or opened here (up to 500 MB), are kept only in this browser (IndexedDB), with the keys (box 1 and box 2). A passkey lock with PRF encrypts them there.

## Polling and rate limit

Each chat's repo is checked with a conditional `GET /repos/{space}/commits?per_page=1` (`If-None-Match`). A 304 doesn't count against GitHub's rate limit, so the full `sync()` only runs when something was written. The open chat is checked every 4 s, recently active ones every 6 s, others every 20 s, everything every 90 s while the tab is hidden. The invite inbox pushes new entries over a WebSocket and is also checked every 15 s; the list of repos is checked once a minute. All of these live in one schedule at the top of `src/lib/session.ts`; the mock build runs it ten times faster for tests.

## Known trade-offs

**Fast sends after a removal (kept by decision, 2026-11-30).** A send skips its own sync when the chat was synced less than 20 s ago (`SEND_FRESH_MS` in `src/lib/session.ts`, passed to keyhold as `sendFreshMs`). Most sends from an open chat then go out in one request instead of three in a row. The cost: if an admin removes someone in another browser in those 20 s, a message can still be encrypted for the epoch before the removal, and the removed person's device still has its keys. An unmodified app drops such messages (keyhold marks them and sends `retracted`), so only a modified app could keep them. The window is at most about 20 s after a removal, and keyhold won't skip the sync while the group's membership has just changed or anything is still waiting to settle. We judged this small and kept it for speed. Setting `SEND_FRESH_MS` to 0 closes the window, at the cost of every send waiting for a sync first. See keyhold's `docs/chat-storage.md` ("Fast sends and removals") and audit item M2 in `docs/chat-audit.md`.

**Who is in a chat is readable from its repo (kept by decision, 2026-12-01).** Messages, attachments, the group's name and picture are encrypted, but the chat's log (`log/…` in the chat repo, see `provider/src/provider.ts`) is not. Every log entry carries the MLS GroupInfo of the step it creates, which holds the member list as device certificates (each with the person's root key and GitHub login), the group's rules (DM or group, admins, who may add, the size limit, banned devices) and the epoch. Joins by invite are written as unencrypted MLS commits whose ticket names who invited whom. Because every step stays in the log, this shows the whole membership history (who joined, left or was removed, and roughly when), not only the current members. Who can read it: GitHub, the people with access to that repo (current members, and anyone who was a member until they were removed), and anyone holding one of their GitHub sign-ins. The public can't, since chat repos are private and their names are random. It has to be readable without the group key, because a new invitee, a new browser of a member, or a device that fell behind joins from the newest GroupInfo with an MLS external commit before it holds any key. The keys and logins in it are already public in each person's `keyhold-id` directory, so what this adds is who is in which chat with whom. Encrypting it would need another way for joiners to get the group state (for example a Welcome from an online member for every join), which would bring back waiting for someone else to be online. See keyhold's `docs/chat-storage.md` (box 5, ordered log) and "Metadata" in `docs/chat-audit.md`.

**A reload within the lock time stays unlocked (since 2026-12-01).** Phones reload a page that sat in the background, and that must not lock the app before its time. So while the app is unlocked, this browser keeps a small record (`lock-resume` in IndexedDB, see `src/lib/lock.ts`) with the time of last use and, for a passkey lock with PRF, the data key as a non-extractable `CryptoKey`. A start within the lock time uses it; a start after that deletes it and opens locked, and locking deletes it first. The cost: if the tab is closed (or the browser quits) while unlocked, the record stays on disk until the next start, and with "Never" as the lock time it stays as long as the app is unlocked. Someone who copies the browser's files in that state can open the stored data without the passkey. The lock still stops anyone using the open app; it protects data at rest only once the app has locked. Locking by hand (or letting it lock) before leaving a computer closes the gap.

## Develop

Run these from the repo root:

```
npm install            # also builds keyhold from GitHub (pinned commit in package.json)
npm run dev -w web     # against real GitHub; sign-in needs the Worker origin, so use the mock for local work
npm run build          # writes the app into worker/public, ready for wrangler deploy
npm run e2e            # mock build + in-memory GitHub and Worker + Playwright, all checks at once
```

`npm run e2e` needs Playwright. It covers a DM, a group, removal, a second device, invitations, Delete/Close/Quit/Block and first-run install, then (`tools/e2e-pending.mjs`, with GitHub writes slowed down or failing) the pending states and the one-tab-per-account rule.
