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
import { HelpList } from './Help';
import { install, useInstallWay } from '../lib/install';
import { dateLocale, LANGS, langChoice, onLang, setLang, t, tr, tx, type LangChoice } from '../i18n';

type SectionId = 'help' | 'appearance' | 'language' | 'notifications' | 'app' | 'devices' | 'privacy' | 'storage' | 'account';
const SECTIONS: { id: SectionId; name: string; icon: () => JSX.Element }[] = [
  { id: 'appearance', name: 'Appearance', icon: Icon.palette },
  { id: 'language', name: 'Language', icon: Icon.globe },
  { id: 'notifications', name: 'Notifications', icon: Icon.bell },
  { id: 'app', name: 'Install app', icon: () => Icon.download() },
  { id: 'devices', name: 'Devices and sync', icon: Icon.devices },
  { id: 'privacy', name: 'Privacy', icon: Icon.privacy },
  { id: 'storage', name: 'Storage', icon: Icon.storage },
  { id: 'account', name: 'Account', icon: Icon.person },
  { id: 'help', name: 'Help', icon: Icon.help },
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
            <a href="#/" className="back-link">{Icon.back()} {t('Chats')}</a>
            <div className="profile">
              <Avatar name={session.login} login={session.login} size="xl" />
              <div className="profile-text">
                <h2>{session.login}</h2>
              </div>
            </div>
            <nav className="settings-nav" aria-label={t('Settings')}>
              {SECTIONS.map((x) => (
                <a key={x.id} href={`#/settings/${x.id}`} className={`settings-tab${x.id === section.id ? ' active' : ''}`} aria-current={x.id === section.id ? 'page' : undefined}>
                  <span className="settings-tab-icon">{x.icon()}</span>
                  <span className="settings-tab-name">{t(x.name)}</span>
                  {x.id === 'devices' && !session.syncOn && <span className="settings-tab-dot" title={t('Sync is off')} />}
                  <span className="settings-tab-chev">{Icon.chevron()}</span>
                </a>
              ))}
            </nav>
          </aside>

          <section className="settings-main" aria-labelledby="settings-title">
            <a href="#/settings" className="back-link mobile-only">{Icon.back()} {t('Settings')}</a>
            <h2 id="settings-title" className="settings-title">{t(section.name)}</h2>
            <ErrorFlash error={error} />

            {section.id === 'appearance' && <Appearance />}
            {section.id === 'language' && <LanguageBox />}
            {section.id === 'help' && <HelpList />}
            {section.id === 'notifications' && <Notifications />}
            {section.id === 'app' && <InstallBox />}

            {section.id === 'devices' && (
              <>
                <section className="box">
                  <div className="box-header">
                    <h3>{t('Devices')}</h3>
                    <Hint text={t('To use another browser or computer, sign in there and use your passkey or recovery code. It joins your chats on its own, but can’t read older messages. Revoking a lost device removes it from every chat the next time a member’s app syncs.')} />
                  </div>
                  {!devices ? (
                    <div className="box-body"><span className="spinner" /></div>
                  ) : (
                    devices.map(({ cert, current }) => (
                      <div className="box-row kv" key={cert.device}>
                        <div>
                          <strong>{tx('Browser {id}', { id: <span className="mono">{cert.deviceId.slice(0, 6)}</span> })}</strong> {current && <span className="label green">{t('This browser')}</span>}
                          <div className="small muted">{t('Added {date}', { date: new Date(cert.issuedAt).toLocaleString(dateLocale()) })}</div>
                        </div>
                        {!current && <button className="btn danger" onClick={() => setRevoke(cert)}>{t('Revoke')}</button>}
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
                  <div className="box-header"><h3>{t('Blocked')}</h3><Hint text={t('Invitations from blocked people are turned down without asking you. Block someone in Contacts or from a chat’s … menu.')} /></div>
                  {session.blocked.size === 0 ? (
                    <div className="box-row muted">{t('No one')}</div>
                  ) : (
                    [...session.blocked].map((a) => (
                      <div className="box-row kv" key={a}>
                        <span className="row" style={{ gap: 8 }}><Avatar name={loginFrom(a)} login={loginFrom(a)} size="sm" /> {loginFrom(a)}</span>
                        <button className="btn" onClick={() => run(() => session.unblock(a))}>{t('Unblock')}</button>
                      </div>
                    ))
                  )}
                </section>
              </>
            )}

            {section.id === 'storage' && (
              <section className="box">
                <div className="box-header"><h3>{t('Your repos')}</h3><Hint text={t('Everything lives in your own GitHub repos. Decrypted messages are kept only in this browser.')} /></div>
                <div className="box-row kv"><span>{t('Public keys')}</span><a className="mono" href={`https://github.com/${session.login}/keyhold-id`} target="_blank" rel="noreferrer">{session.login}/keyhold-id</a></div>
                <div className="box-row kv"><span>{t('Encrypted backup')}</span><a className="mono" href={`https://github.com/${session.login}/${session.homeRepo}`} target="_blank" rel="noreferrer">{session.login}/{session.homeRepo}</a></div>
                <div className="box-row kv"><span>{t('Chats')}</span><span className="mono">ghchat-…</span></div>
              </section>
            )}

            {section.id === 'account' && (
              <>
                <section className="box">
                  <div className="box-row kv">
                    <span>{t('Sign out')} <Hint text={t('Signs out of GitHub here. Your keys stay in this browser, so signing back in picks up where you left off.')} /></span>
                    <button className="btn" onClick={() => { session.stop(); forgetAvatars(); signOut(); location.hash = ''; location.reload(); }}>{t('Sign out')}</button>
                  </div>
                </section>
                <section className="box danger-box">
                  <div className="box-header"><h3>{t('Danger zone')}</h3></div>
                  <div className="box-row kv">
                    <span>{t('Forget this browser')} <Hint text={t('Removes this browser’s keys and messages. You’ll need your recovery code to come back.')} /></span>
                    <button className="btn danger" onClick={() => run(async () => { if (!(await ask({ title: t('Forget this browser?'), body: t('Its keys and message history are deleted. You need your recovery code to use this account here again.'), confirm: t('Forget this browser'), danger: true }))) return; await session.forgetBrowser(); forgetAvatars(); signOut(); location.hash = ''; location.reload(); })}>{t('Forget')}</button>
                  </div>
                  <div className="box-row kv">
                    <span>{t('Reset encryption key')} <Hint text={t('Only if you lost your recovery code. Your GitHub account stays; people invite your new key again.')} /></span>
                    <button className="btn danger" onClick={() => setReset(true)}>{t('Reset')}</button>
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
        <h3>{t('Chat over GitHub app')}</h3>
        <Hint text={way === 'ios'
          ? t('The app opens in its own screen, with an icon on the Home Screen. It keeps its own storage, apart from Safari: sign in there once more and use your passkey or recovery code.')
          : t('The app opens in its own window, with an icon in the Dock or the app list and the unread count on it. It is this same site, with the same chats, and updates by itself.')} />
        <span className="spacer" />
        {done && <span className="label green">{t('Installed')}</span>}
      </div>
      <ErrorFlash error={error} />
      {way === 'app' && <div className="box-row muted">{t('You’re using the app.')}</div>}
      {way === 'installed' && <div className="box-row muted">{t('Open it from your Dock, Start menu or Home Screen.')}</div>}
      {way === 'button' && (
        <div className="box-row kv">
          <span>{t('Its own window and icon')}</span>
          <button className="btn primary" disabled={busy} onClick={() => run(() => install())}>{Icon.download()} {t('Install')}</button>
        </div>
      )}
      {way === 'ios' && (
        <ol className="box-row install-steps">
          <li>{tx('Tap {share}', { share: <strong>{t('Share')}</strong> })} <ShareIcon /></li>
          <li>{tx('Tap {add}', { add: <strong>{t('Add to Home Screen')}</strong> })}</li>
        </ol>
      )}
      {way === 'mac-safari' && (
        <ol className="box-row install-steps">
          <li>{tx('Open the {file} menu', { file: <strong>{t('File')}</strong> })}</li>
          <li>{tx('Choose {add}', { add: <strong>{t('Add to Dock')}</strong> })}</li>
        </ol>
      )}
      {way === 'menu' && <div className="box-row muted">{tx('Installed already, or choose {install} in the browser’s menu.', { install: <strong>{t('Install')}</strong> })}</div>}
      {way === 'none' && <div className="box-row muted">{t('This browser can’t install apps. Use Chrome, Edge or Safari.')}</div>}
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
        <div className="box-header"><h3>{t('Theme')}</h3></div>
        <div className="box-body">
          <div className="themes" role="radiogroup" aria-label={t('Theme')}>
            {THEMES.map((th) => (
              <button
                key={th.id}
                type="button"
                role="radio"
                aria-checked={theme === th.id}
                className={`theme-card${theme === th.id ? ' on' : ''}`}
                onClick={() => setTheme(th.id)}
              >
                {th.id === 'system' ? (
                  <span className="theme-split"><ThemePreview id="light" /><ThemePreview id="dark" /></span>
                ) : (
                  <ThemePreview id={th.id} />
                )}
                <span className="theme-name">
                  <span className="theme-radio">{theme === th.id && Icon.check(12)}</span>
                  {t(th.name)}
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}

/** Settings > Language: the app's language, on this browser. Starts as the browser's own. */
export function LanguageBox() {
  const [choice, setChoice] = useState<LangChoice>(langChoice);
  useEffect(() => onLang(() => setChoice(langChoice())), []);
  return (
    <section className="box">
      <div className="lang-list" role="radiogroup" aria-label={t('Language')}>
        {LANGS.map((l) => (
          <button key={l.id} type="button" role="radio" aria-checked={choice === l.id} className={`box-row lang-item${choice === l.id ? ' on' : ''}`} onClick={() => setLang(l.id)}>
            <span className="theme-radio">{choice === l.id && Icon.check(12)}</span>
            <span>{l.id === 'auto' ? t(l.name) : l.name}</span>
          </button>
        ))}
      </div>
    </section>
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
        <h3>{t('New messages')}</h3>
        <Hint text={t('Shown while Chat over GitHub is open in a tab you aren’t looking at. Nothing arrives when the tab is closed. While the app is locked, it only says that something new arrived.')} />
      </div>
      <div className="box-row kv">
        <label htmlFor="notify-on">{t('Notifications')}</label>
        <Switch id="notify-on" on={on} disabled={perm === 'unsupported' || perm === 'denied'} onChange={(v) => void setNotify(v)} />
      </div>
      {perm === 'denied' && <div className="box-row small muted">{t('Blocked in this browser’s site settings.')}</div>}
      {perm === 'unsupported' && <div className="box-row small muted">{t('This browser can’t show notifications. On a phone, add the app to the home screen first.')}</div>}
      <div className="box-row kv">
        <label htmlFor="notify-sound">{t('Sound')}</label>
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
    <Modal title={t('Revoke device')} onClose={onClose}>
      <p>{tx('Revoking needs your identity key, so enter your recovery code. The device {id} will be removed from every chat.', { id: <span className="mono">{cert.deviceId.slice(0, 6)}</span> })}</p>
      <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('Recovery code')} aria-label={t('Recovery code')} />
      <ErrorFlash error={error} />
      <button className="btn danger block" disabled={busy || code.trim().length < 20} onClick={() => run(async () => { await session.revokeDevice(cert.device, code); onDone(); })}>
        {busy ? <span className="spinner" /> : t('Revoke device')}
      </button>
    </Modal>
  );
}

function ResetModal({ session, onClose }: { session: Session; onClose: () => void }) {
  return (
    <Modal title={t('Reset your encryption key')} onClose={onClose}>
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
        <h3>{t('Add browsers with a passkey')}</h3>
        <Hint text={t('Your key is saved, encrypted, so a passkey opens it. A new browser then needs only the passkey (Touch ID, Face ID, Windows Hello or a password manager), not the recovery code. Keep the code too: passkeys work only on this address.')} />
        <span className="spacer" />
        {on === undefined ? <span className="spinner" /> : on ? <span className="label green">{t('On')}</span> : <span className="label">{t('Off')}</span>}
      </div>
      {on === false && (
        <div className="box-row stack">
          <ErrorFlash error={error} />
          {open ? (
            <>
              <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('Recovery code')} aria-label={t('Recovery code for the passkey copy')} autoFocus />
              <button className="btn primary" disabled={busy || code.trim().length < 20} onClick={() => run(async () => { await session.addPasskeyBackup(code); setCode(''); setOpen(false); })}>
                {busy ? <span className="spinner" /> : t('Save with a passkey')}
              </button>
            </>
          ) : (
            <button className="btn primary" onClick={() => setOpen(true)}>{t('Set up')}</button>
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
        <h3>{t('Sync across browsers')}</h3>
        <Hint text={tx('Your chat list, contacts and the key you trust for each, deleted and closed chats, read marks, blocks and declined invitations are kept, encrypted, in {repo}. Your other browsers apply them within about a minute.', { repo: <span className="mono">{session.login}/{session.homeRepo}</span> })} />
        <span className="spacer" />
        {session.syncOn ? <span className="label green">{t('On')}</span> : <span className="label">{t('Off')}</span>}
      </div>
      {session.syncOn ? (
        session.syncError ? <div className="box-row"><div className="flash warn">{t('Sync problem: {error}', { error: tr(session.syncError) })}</div></div> : null
      ) : (
        <div className="box-row stack">
          <ErrorFlash error={error} />
          <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('Recovery code')} aria-label={t('Recovery code for sync')} />
          <button className="btn primary" disabled={busy || code.trim().length < 20} onClick={() => run(() => session.enableSync(code))}>
            {busy ? <span className="spinner" /> : t('Turn on sync')}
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
  const time = (at: number) => new Date(at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (
    <section className="box">
      <div className="box-header"><h3>{t('Connection')}</h3><Hint text={t('Requests this browser made to GitHub since the page opened. A screenshot of this helps find why messages are slow.')} /></div>
      <div className="box-row kv"><span>{t('Last {mins} min', { mins })}</span><span className="mono">{t('{ok} ok · {failed} failed · {slow} slow · avg {avg} ms', { ok: n.ok, failed: n.failed, slow: n.slow, avg })}</span></div>
      {n.problems.length === 0 ? (
        <div className="box-row muted">{t('No problems')}</div>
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
