import { useEffect, useState } from 'react';
import { CONFIG } from '../config';
import { mockSignIn, startWebFlow, type AuthState } from '../lib/auth';
import { ErrorFlash, Icon, useAction } from '../ui';
import { t } from '../i18n';
import { GuideCorner } from './Help';

/** The welcome: what the app is, in three lines, and the way in. */
export function SignIn({ onSignedIn, initialError }: { onSignedIn: (a: AuthState) => void; initialError?: string }) {
  const { busy, error, run, setError } = useAction();
  const [mockLogin, setMockLogin] = useState('');

  useEffect(() => {
    if (initialError) setError(initialError);
  }, []);

  return (
    <div className="page">
      <GuideCorner />
      <div className="narrow welcome">
        <div className="center stack" style={{ alignItems: 'center', gap: 16, marginTop: 24 }}>
          <span className="logo big">{Icon.logo()}</span>
          <h1>Chat over GitHub</h1>
        </div>
        <ul className="welcome-points">
          <li><span className="welcome-icon">{Icon.lock(16)}</span>{t('Private chats, encrypted end to end')}</li>
          <li><span className="welcome-icon">{Icon.storage()}</span>{t('Stored in your own GitHub account')}</li>
          <li><span className="welcome-icon">{Icon.people()}</span>{t('Only the people in a chat can read it')}</li>
        </ul>
        <div className="box">
          <div className="box-body stack">
            <ErrorFlash error={error} />
            {CONFIG.mock ? (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => onSignedIn(await mockSignIn(mockLogin)));
                }}
              >
                <label className="field">
                  {t('Test account')}
                  <input className="input" value={mockLogin} onChange={(e) => setMockLogin(e.target.value)} placeholder="alice" autoFocus />
                </label>
                <button className="btn primary block" disabled={busy || !mockLogin}>{t('Sign in (test GitHub)')}</button>
              </form>
            ) : (
              <button className="btn primary block" disabled={busy} onClick={() => run(startWebFlow)}>
                {t('Sign in with GitHub')}
              </button>
            )}
          </div>
        </div>
        <p className="center small"><a href="#/help">{t('How it works')}</a></p>
      </div>
    </div>
  );
}
