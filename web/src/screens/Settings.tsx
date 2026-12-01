import { useEffect, useState } from 'react';
import type { DeviceCertificate } from 'keyhold/chat';
import { signOut } from '../lib/auth';
import { onTheme, setTheme, themeChoice, THEMES } from '../lib/prefs';
import { notifyOn, notifyPermission, onNotifyPrefs, setNotify, setSound, soundOn } from '../lib/notify';
import { loginFrom, type Session } from '../lib/session';
import { ask, Avatar, ErrorFlash, Hint, Icon, Modal, useAction, useSession } from '../ui';
import { forgetAvatars } from '../lib/avatars';
import { ResetKeyForm } from './Onboarding';
import { LockBox } from './Lock';
import { install, useInstallWay } from '../lib/install';

type SectionId = 'appearance' | 'notifications' | 'app' | 'devices' | 'privacy' | 'storage' | 'account';
const SECTIONS: { id: SectionId; name: string; icon: () => JSX.Element }[] = [
  { id: 'appearance', name: 'Appearance', icon: Icon.palette },
  { id: 'notifications', name: 'Notifications', icon: Icon.bell },
  { id: 'app', name: 'Install app', icon: () => Icon.download() },
  { id: 'devices', name: 'Devices and sync', icon: Icon.devices },
  { id: 'privacy', name: 'Privacy', icon: Icon.privacy },
  { id: 'storage', name: 'Storage', icon: Icon.storage },
  { id: 'account', name: 'Account', icon: Icon.person },
];

/** Settings: a list of sections on the left, the chosen one on the right.
 *  On a phone, #/settings is the list and #/settings/<id> one section. */
export function Settings({ session, route }: { session: Session; route: string }) {
  useSession(session);
  const asked = route.split('/')[2] as SectionId | undefined;
  const picked = SECTIONS.find((x) => x.id === asked);
  const section = picked ?? SECTIONS[0]!;
  const [devices, setDevices] = useState<{ cert: DeviceCertificate; current: boolean }[]>();
  const [revoke, setRevoke] = useState<DeviceCertificate>();
  const [reset, setReset] = useState(false);
  const { error, run } = useAction();
  const load = () => run(async () => setDevices(await session.myDevices()));
  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="app">
      <div className="page">
        <div className={`settings${picked ? ' has-section' : ''}`}>
          <aside className="settings-side">
            <a href="#/" className="back-link">{Icon.back()} Chats</a>
            <div className="profile">
              <Avatar name={session.login} login={session.login} size="xl" />
              <div className="profile-text">
                <h2>{session.login}</h2>
              </div>
            </div>
            <nav className="settings-nav" aria-label="Settings">
              {SECTIONS.map((x) => (
                <a key={x.id} href={`#/settings/${x.id}`} className={`settings-tab${x.id === section.id ? ' active' : ''}`} aria-current={x.id === section.id ? 'page' : undefined}>
                  <span className="settings-tab-icon">{x.icon()}</span>
                  <span className="settings-tab-name">{x.name}</span>
                  {x.id === 'devices' && !session.syncOn && <span className="settings-tab-dot" title="Sync is off" />}
                  <span className="settings-tab-chev">{Icon.chevron()}</span>
                </a>
              ))}
            </nav>
          </aside>

          <section className="settings-main" aria-labelledby="settings-title">
            <a href="#/settings" className="back-link mobile-only">{Icon.back()} Settings</a>
            <h2 id="settings-title" className="settings-title">{section.name}</h2>
            <ErrorFlash error={error} />

            {section.id === 'appearance' && <Appearance />}
            {section.id === 'notifications' && <Notifications />}
            {section.id === 'app' && <InstallBox />}

            {section.id === 'devices' && (
              <>
                <section className="box">
                  <div className="box-header">
                    <h3>Devices</h3>
                    <Hint text="To use another browser or computer, sign in there and use your passkey or recovery code. It joins your chats on its own, but can't read older messages. Revoking a lost device removes it from every chat the next time a member's app syncs." />
                  </div>
                  {!devices ? (
                    <div className="box-body"><span className="spinner" /></div>
                  ) : (
                    devices.map(({ cert, current }) => (
                      <div className="box-row kv" key={cert.device}>
                        <div>
                          <strong>Browser <span className="mono">{cert.deviceId.slice(0, 6)}</span></strong> {current && <span className="label green">This browser</span>}
                          <div className="small muted">Added {new Date(cert.issuedAt).toLocaleString()}</div>
                        </div>
                        {!current && <button className="btn danger" onClick={() => setRevoke(cert)}>Revoke</button>}
                      </div>
                    ))
                  )}
                </section>
                <PasskeyBackupBox session={session} />
                <SyncBox session={session} />
                <ConnectionBox session={session} />
              </>
            )}

            {section.id === 'privacy' && (
              <>
                <LockBox session={session} />
                <section className="box">
                  <div className="box-header"><h3>Blocked</h3><Hint text="Invitations from blocked people are turned down without asking you. Block someone in Contacts or from a chat's … menu." /></div>
                  {session.blocked.size === 0 ? (
                    <div className="box-row muted">No one</div>
                  ) : (
                    [...session.blocked].map((a) => (
                      <div className="box-row kv" key={a}>
                        <span className="row" style={{ gap: 8 }}><Avatar name={loginFrom(a)} login={loginFrom(a)} size="sm" /> {loginFrom(a)}</span>
                        <button className="btn" onClick={() => run(() => session.unblock(a))}>Unblock</button>
                      </div>
                    ))
                  )}
                </section>
              </>
            )}

            {section.id === 'storage' && (
              <section className="box">
                <div className="box-header"><h3>Your repos</h3><Hint text="Everything lives in your own GitHub repos. Decrypted messages are kept only in this browser." /></div>
                <div className="box-row kv"><span>Public keys</span><a className="mono" href={`https://github.com/${session.login}/keyhold-id`} target="_blank" rel="noreferrer">{session.login}/keyhold-id</a></div>
                <div className="box-row kv"><span>Encrypted backup</span><a className="mono" href={`https://github.com/${session.login}/${session.homeRepo}`} target="_blank" rel="noreferrer">{session.login}/{session.homeRepo}</a></div>
                <div className="box-row kv"><span>Chats</span><span className="mono">ghchat-…</span></div>
              </section>
            )}

            {section.id === 'account' && (
              <>
                <section className="box">
                  <div className="box-row kv">
                    <span>Sign out <Hint text="Signs out of GitHub here. Your keys stay in this browser, so signing back in picks up where you left off." /></span>
                    <button className="btn" onClick={() => { session.stop(); forgetAvatars(); signOut(); location.hash = ''; location.reload(); }}>Sign out</button>
                  </div>
                </section>
                <section className="box danger-box">
                  <div className="box-header"><h3>Danger zone</h3></div>
                  <div className="box-row kv">
                    <span>Forget this browser <Hint text="Removes this browser's keys and messages. You'll need your recovery code to come back." /></span>
                    <button className="btn danger" onClick={() => run(async () => { if (!(await ask({ title: 'Forget this browser?', body: 'Its keys and message history are deleted. You need your recovery code to use this account here again.', confirm: 'Forget this browser', danger: true }))) return; await session.forgetBrowser(); forgetAvatars(); signOut(); location.hash = ''; location.reload(); })}>Forget</button>
                  </div>
                  <div className="box-row kv">
                    <span>Reset encryption key <Hint text="Only if you lost your recovery code. Your GitHub account stays; people invite your new key again." /></span>
                    <button className="btn danger" onClick={() => setReset(true)}>Reset</button>
                  </div>
                </section>
              </>
            )}
          </section>
        </div>
      </div>
      {revoke && <RevokeModal session={session} cert={revoke} onClose={() => setRevoke(undefined)} onDone={() => { setRevoke(undefined); void load(); }} />}
      {reset && <ResetModal session={session} onClose={() => setReset(false)} />}
    </div>
  );
}

/** Installing the app: its own window and icon. Chrome and Edge get a button; Safari is by hand. */
function InstallBox() {
  const way = useInstallWay();
  const { busy, error, run } = useAction();
  const done = way === 'app' || way === 'installed';
  return (
    <section className="box">
      <div className="box-header">
        <h3>Chat over GitHub app</h3>
        <Hint text={way === 'ios'
          ? 'The app opens in its own screen, with an icon on the Home Screen. It keeps its own storage, apart from Safari: sign in there once more and use your passkey or recovery code.'
          : 'The app opens in its own window, with an icon in the Dock or the app list and the unread count on it. It is this same site, with the same chats, and updates by itself.'} />
        <span className="spacer" />
        {done && <span className="label green">Installed</span>}
      </div>
      <ErrorFlash error={error} />
      {way === 'app' && <div className="box-row muted">You're using the app.</div>}
      {way === 'installed' && <div className="box-row muted">Open it from your Dock, Start menu or Home Screen.</div>}
      {way === 'button' && (
        <div className="box-row kv">
          <span>Its own window and icon</span>
          <button className="btn primary" disabled={busy} onClick={() => run(() => install())}>{Icon.download()} Install</button>
        </div>
      )}
      {way === 'ios' && (
        <ol className="box-row install-steps">
          <li>Tap <strong>Share</strong> <ShareIcon /></li>
          <li>Tap <strong>Add to Home Screen</strong></li>
        </ol>
      )}
      {way === 'mac-safari' && (
        <ol className="box-row install-steps">
          <li>Open the <strong>File</strong> menu</li>
          <li>Choose <strong>Add to Dock</strong></li>
        </ol>
      )}
      {way === 'menu' && <div className="box-row muted">Installed already, or choose <strong>Install</strong> in the browser's menu.</div>}
      {way === 'none' && <div className="box-row muted">This browser can't install apps. Use Chrome, Edge or Safari.</div>}
    </section>
  );
}

/** Safari's Share button, so the step matches what's on screen. */
function ShareIcon() {
  return (
    <svg className="share-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12M8 7l4-4 4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" />
    </svg>
  );
}

/** Theme cards, each a tiny picture of the app in that theme. */
function Appearance() {
  const [theme, setThemeState] = useState(themeChoice);
  useEffect(() => onTheme(() => setThemeState(themeChoice())), []);
  return (
    <>
      <section className="box">
        <div className="box-header"><h3>Theme</h3></div>
        <div className="box-body">
          <div className="themes" role="radiogroup" aria-label="Theme">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={theme === t.id}
                className={`theme-card${theme === t.id ? ' on' : ''}`}
                onClick={() => setTheme(t.id)}
              >
                {t.id === 'system' ? (
                  <span className="theme-split"><ThemePreview id="light" /><ThemePreview id="dark" /></span>
                ) : (
                  <ThemePreview id={t.id} />
                )}
                <span className="theme-name">
                  <span className="theme-radio">{theme === t.id && Icon.check(12)}</span>
                  {t.name}
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}

/** Settings > Notifications: per browser, for messages that come while the tab is in the background. */
function Notifications() {
  const [, redraw] = useState(0);
  useEffect(() => onNotifyPrefs(() => redraw((n) => n + 1)), []);
  const perm = notifyPermission();
  const on = notifyOn();
  return (
    <section className="box">
      <div className="box-header">
        <h3>New messages</h3>
        <Hint text="Shown while Chat over GitHub is open in a tab you aren't looking at. Nothing arrives when the tab is closed. While the app is locked, it only says that something new arrived." />
      </div>
      <div className="box-row kv">
        <label htmlFor="notify-on">Notifications</label>
        <Switch id="notify-on" on={on} disabled={perm === 'unsupported' || perm === 'denied'} onChange={(v) => void setNotify(v)} />
      </div>
      {perm === 'denied' && <div className="box-row small muted">Blocked in this browser’s site settings.</div>}
      {perm === 'unsupported' && <div className="box-row small muted">This browser can’t show notifications. On a phone, add the app to the home screen first.</div>}
      <div className="box-row kv">
        <label htmlFor="notify-sound">Sound</label>
        <Switch id="notify-sound" on={soundOn()} onChange={setSound} />
      </div>
    </section>
  );
}

function Switch({ id, on, disabled, onChange }: { id: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button id={id} type="button" role="switch" aria-checked={on} className={`switch${on ? ' on' : ''}`} disabled={disabled} onClick={() => onChange(!on)}>
      <span className="switch-knob" />
    </button>
  );
}

function ThemePreview({ id }: { id: 'light' | 'dark' | 'dimmed' }) {
  return (
    <span className="theme-preview" data-theme-preview={id} aria-hidden="true">
      <span className="tp-side"><i /><i /><i /></span>
      <span className="tp-chat">
        <span className="tp-bubble theirs" />
        <span className="tp-bubble mine" />
        <span className="tp-bubble theirs short" />
        <span className="tp-composer" />
      </span>
    </span>
  );
}

function RevokeModal({ session, cert, onClose, onDone }: { session: Session; cert: DeviceCertificate; onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Modal title="Revoke device" onClose={onClose}>
      <p>Revoking needs your identity key, so enter your recovery code. The device <span className="mono">{cert.deviceId.slice(0, 6)}</span> will be removed from every chat.</p>
      <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Recovery code" aria-label="Recovery code" />
      <ErrorFlash error={error} />
      <button className="btn danger block" disabled={busy || code.trim().length < 20} onClick={() => run(async () => { await session.revokeDevice(cert.device, code); onDone(); })}>
        {busy ? <span className="spinner" /> : 'Revoke device'}
      </button>
    </Modal>
  );
}

function ResetModal({ session, onClose }: { session: Session; onClose: () => void }) {
  return (
    <Modal title="Reset your encryption key" onClose={onClose}>
      <ResetKeyForm session={session} onDone={() => { location.hash = ''; location.reload(); }} />
    </Modal>
  );
}

/** A copy of the key that a passkey opens: a new browser then needs only the passkey. */
function PasskeyBackupBox({ session }: { session: Session }) {
  const [code, setCode] = useState('');
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => {
    if (session.passkeyBackup === undefined) void session.checkPasskeyBackup().catch(() => undefined);
  }, []);
  if (!session.passkeysAvailable) return null;
  const on = session.passkeyBackup;
  return (
    <section className="box">
      <div className="box-header">
        <h3>Add browsers with a passkey</h3>
        <Hint text="Your key is saved, encrypted, so a passkey opens it. A new browser then needs only the passkey (Touch ID, Face ID, Windows Hello or a password manager), not the recovery code. Keep the code too: passkeys work only on this address." />
        <span className="spacer" />
        {on === undefined ? <span className="spinner" /> : on ? <span className="label green">On</span> : <span className="label">Off</span>}
      </div>
      {on === false && (
        <div className="box-row stack">
          <ErrorFlash error={error} />
          {open ? (
            <>
              <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Recovery code" aria-label="Recovery code for the passkey copy" autoFocus />
              <button className="btn primary" disabled={busy || code.trim().length < 20} onClick={() => run(async () => { await session.addPasskeyBackup(code); setCode(''); setOpen(false); })}>
                {busy ? <span className="spinner" /> : 'Save with a passkey'}
              </button>
            </>
          ) : (
            <button className="btn primary" onClick={() => setOpen(true)}>Set up</button>
          )}
        </div>
      )}
    </section>
  );
}

function SyncBox({ session }: { session: Session }) {
  const [code, setCode] = useState('');
  const { busy, error, run } = useAction();
  return (
    <section className="box">
      <div className="box-header">
        <h3>Sync across browsers</h3>
        <Hint text={<>Your chat list, contacts and the key you trust for each, deleted and closed chats, read marks, blocks and declined invitations are kept, encrypted, in <span className="mono">{session.login}/{session.homeRepo}</span>. Your other browsers apply them within about a minute.</>} />
        <span className="spacer" />
        {session.syncOn ? <span className="label green">On</span> : <span className="label">Off</span>}
      </div>
      {session.syncOn ? (
        session.syncError ? <div className="box-row"><div className="flash warn">Sync problem: {session.syncError}</div></div> : null
      ) : (
        <div className="box-row stack">
          <ErrorFlash error={error} />
          <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Recovery code" aria-label="Recovery code for sync" />
          <button className="btn primary" disabled={busy || code.trim().length < 20} onClick={() => run(() => session.enableSync(code))}>
            {busy ? <span className="spinner" /> : 'Turn on sync'}
          </button>
        </div>
      )}
    </section>
  );
}

/** How this browser's requests to GitHub are going: for telling a bad network from an app bug. */
function ConnectionBox({ session }: { session: Session }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 2_000);
    return () => clearInterval(t);
  }, []);
  const n = session.net;
  const mins = Math.max(1, Math.round((Date.now() - n.since) / 60_000));
  const avg = n.ok ? Math.round(n.totalMs / n.ok) : 0;
  const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (
    <section className="box">
      <div className="box-header"><h3>Connection</h3><Hint text="Requests this browser made to GitHub since the page opened. A screenshot of this helps find why messages are slow." /></div>
      <div className="box-row kv"><span>Last {mins} min</span><span className="mono">{n.ok} ok · {n.failed} failed · {n.slow} slow · avg {avg} ms</span></div>
      {n.problems.length === 0 ? (
        <div className="box-row muted">No problems</div>
      ) : (
        n.problems.map((p, i) => (
          <div className="box-row small" key={i}>
            <div className="mono">{time(p.at)} {p.how}{p.ms ? ` (${(p.ms / 1000).toFixed(1)} s)` : ''}</div>
            <div className="mono muted" style={{ wordBreak: 'break-all' }}>{p.what}</div>
          </div>
        ))
      )}
    </section>
  );
}
