import { useEffect, useState } from 'react';
import { finishWebFlow, loadAuth, signOut, type AuthState } from './lib/auth';
import { Session } from './lib/session';
import { acquireTabLock, takeOverTab } from './lib/tab-lock';
import { SignIn } from './screens/SignIn';
import { Install, NewIdentity, ResetElsewhere, Restore } from './screens/Onboarding';
import { Home } from './screens/Home';
import { Settings } from './screens/Settings';
import { ErrorFlash, FloatingNotices, useHash, useSession } from './ui';
import { ProgressPopup } from './screens/Progress';
import { Locked } from './screens/Lock';
import { startNotifier } from './lib/notify';
import { Help } from './screens/Help';
import { t } from './i18n';

export function App() {
  const [auth, setAuth] = useState<AuthState | undefined>();
  const [booting, setBooting] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    finishWebFlow()
      .then((a) => setAuth(a ?? loadAuth()))
      .catch((e) => {
        setError(e instanceof Error ? e.message : String(e));
        setAuth(loadAuth());
      })
      .finally(() => setBooting(false));
  }, []);

  const route = useHash();
  if (booting) return <Loading />;
  if (!auth) return route === '/help' ? <Help /> : <SignIn onSignedIn={setAuth} initialError={error} />;
  return (
    <Signed
      key={auth.id}
      auth={auth}
      onSignOut={() => { signOut(); setAuth(undefined); }}
      onSignedOut={() => { setError(t('Signed out. Please sign in again.')); setAuth(undefined); }}
    />
  );
}

function Signed({ auth, onSignOut, onSignedOut }: { auth: AuthState; onSignOut: () => void; onSignedOut: () => void }) {
  const [session] = useState(() => new Session(auth));
  // 'here': this tab runs the account. 'elsewhere': another tab of this browser does.
  const [tab, setTab] = useState<'checking' | 'here' | 'elsewhere'>('checking');
  useEffect(() => {
    let alive = true;
    let release: (() => void) | undefined;
    void acquireTabLock(String(auth.id), async () => {
      // Another tab took over. Show that at once; it starts as soon as this tab's running work
      // has finished. Cut off at the time limit: reload, which ends anything still in flight.
      if (alive) setTab('elsewhere');
      if (!(await session.handOver())) location.reload();
    }).then((lock) => {
      if (!alive) {
        if (lock.held) lock.release();
        return;
      }
      if (!lock.held) return setTab('elsewhere');
      release = lock.release;
      setTab('here');
      void session.start();
    });
    return () => {
      alive = false;
      session.stop();
      release?.();
    };
  }, [session]);
  useSession(session);
  useIdleLock(session);
  // Title and icon count, notifications and sound for messages that come while the tab is away.
  useEffect(() => (tab === 'here' ? startNotifier(session) : undefined), [session, tab]);
  const route = useHash();
  // GitHub turned the sign-in down for good: go to the sign-in screen instead of a stuck warning.
  useEffect(() => {
    if (!session.signedOut) return;
    session.stop();
    onSignedOut();
  }, [session.signedOut]);

  if (tab === 'checking') return <Loading />;
  // Locking after time away: show nothing of the app until the lock screen opens.
  if (session.idleLocking) return <Loading />;
  if (tab === 'elsewhere') return <OpenElsewhere />;

  const screen = (() => {
    // Signed in, help is a Settings section; the setup screens' "?" opens it on its own page.
    if (route === '/help' && session.phase === 'ready') return <Settings session={session} route="/settings/help" />;
    if (route === '/help' && session.phase !== 'locked' && session.phase !== 'loading') return <Help />;
    switch (session.phase) {
      case 'loading':
        return <Loading />;
      case 'locked':
        return <Locked session={session} />;
      case 'error':
        return (
          <div className="page"><div className="narrow">
            <ErrorFlash error={session.error} />
            <button className="btn" onClick={() => location.reload()}>{t('Try again')}</button>
            <button className="btn" onClick={onSignOut}>{t('Sign out')}</button>
          </div></div>
        );
      case 'install':
        return <Install session={session} />;
      case 'new-identity':
        return <NewIdentity session={session} />;
      case 'restore':
        return <Restore session={session} />;
      case 'reset-elsewhere':
        return <ResetElsewhere session={session} />;
      case 'ready':
        return route === '/settings' || route.startsWith('/settings/') ? <Settings session={session} route={route} /> : <Home session={session} route={route} />;
    }
  })();
  return (
    <>
      {screen}
      <ProgressPopup session={session} />
      <FloatingNotices />
    </>
  );
}

/**
 * Lock after 10 minutes without a click, key, scroll or touch in this tab. Checked against the
 * clock, so a computer that slept for longer locks as soon as it wakes. Locking reloads the page:
 * nothing of the open app (keys, messages) stays in memory, and it opens to the lock screen.
 */
function useIdleLock(session: Session) {
  const idle = session.lockIdleMs;
  const on = session.phase === 'ready' && !!session.lock && idle > 0;
  useEffect(() => {
    if (!on) return;
    // Counted from the last use before a reload too (the phone reloads pages in the background).
    let last = Math.min(session.lastUse, Date.now());
    const seen = () => { last = Date.now(); };
    // Locking is the session's (it also checks first thing when the tab is shown again).
    const check = () => {
      if (!session.lockIfIdle(last)) void session.noteUse(last);
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove'] as const;
    for (const e of events) addEventListener(e, seen, { passive: true });
    document.addEventListener('visibilitychange', check);
    addEventListener('pagehide', check);
    const t = setInterval(check, 15_000);
    return () => {
      for (const e of events) removeEventListener(e, seen);
      document.removeEventListener('visibilitychange', check);
      removeEventListener('pagehide', check);
      clearInterval(t);
    };
  }, [on, idle, session]);
}

function OpenElsewhere() {
  return (
    <div className="page"><div className="narrow elsewhere">
      <h1>{t('Open in another tab')}</h1>
      <p className="muted">{t('Chat over GitHub runs in one tab or window at a time.')}</p>
      <button className="btn primary" onClick={takeOverTab}>{t('Use here')}</button>
    </div></div>
  );
}

function Loading() {
  return <div className="empty" style={{ height: '100%' }}><span className="spinner" /></div>;
}
