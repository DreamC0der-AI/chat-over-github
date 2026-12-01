import { useEffect, useState } from 'react';
import { CONFIG, installUrl, newHomeRepoUrl } from '../config';
import type { Session } from '../lib/session';
import { ErrorFlash, Hint, Icon, useAction } from '../ui';
import { t, tx } from '../i18n';
import { GuideCorner } from './Help';

/** The first run's three steps, in order. A new browser of an existing account skips them all. */
const SETUP = ['Connect GitHub', 'Create your identity', 'Save your recovery code'] as const;

/** "Step 2 of 3" with a bar of three parts: where you are in the first run. */
function SetupSteps({ at }: { at: 1 | 2 | 3 }) {
  return (
    <div className="setup-steps" aria-label={t('Step {i} of {n}', { i: at, n: SETUP.length })}>
      <div className="setup-bar" aria-hidden="true">
        {SETUP.map((s, i) => <span key={s} className={i < at - 1 ? 'done' : i === at - 1 ? 'now' : undefined} />)}
      </div>
      <span className="small muted">{t('Step {i} of {n}', { i: at, n: SETUP.length })}</span>
    </div>
  );
}

function Frame({ title, step, why, children }: { title: string; step?: 1 | 2 | 3; why?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="page">
      <GuideCorner />
      <div className="narrow">
        <div className="center stack" style={{ alignItems: 'center', marginTop: 16 }}>
          <span className="logo big">{Icon.logo()}</span>
          {step && <SetupSteps at={step} />}
          <h2>{title}</h2>
          {why && <p className="setup-why muted">{why}</p>}
        </div>
        {children}
      </div>
    </div>
  );
}

export function Install({ session }: { session: Session }) {
  const home = CONFIG.homeRepo;
  const [created, setCreated] = useState(() => localStorage.getItem('kh.homeCreated') === session.login);
  const [opened, setOpened] = useState(false);

  // Watch for the install: poll while this screen is up, and right away when the tab regains focus.
  useEffect(() => {
    let stop = false;
    const check = () => { if (!stop) void session.pollInstall(); };
    const t = setInterval(check, opened ? 4000 : 10000);
    addEventListener('focus', check);
    return () => {
      stop = true;
      clearInterval(t);
      removeEventListener('focus', check);
    };
  }, [opened]);

  const markCreated = () => {
    localStorage.setItem('kh.homeCreated', session.login);
    setCreated(true);
  };

  return (
    <Frame title={t(SETUP[0])} step={1} why={t('Each chat is a private repo in your GitHub account. The app gets only the repos you give it.')}>
      <div className="box">
        {session.homeNotSelected && (
          <div className="box-body stack">
            <div className="flash warn">
              {tx('The app is installed, but {home} isn’t one of its repos. Open the {settings}, add {home} under Repository access, and save.', {
                home: <code>{home}</code>,
                settings: <a href={session.installSettingsUrl()} target="_blank" rel="noreferrer">{t('install settings')}</a>,
              })}
            </div>
          </div>
        )}
        <div className="box-row stack">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="setup-task"><TaskMark done={created} /><strong>{tx('Create a private repo named {home}', { home: <code>{home}</code> })}</strong> <Hint text={t('Chat over GitHub only gets access to repos you pick, and GitHub makes you pick at least one. The name and “Private” are filled in for you, so just press Create repository. The app keeps your encrypted settings and key backup there.')} /></span>
          </div>
          <div className="row">
            <a className={`btn${created ? '' : ' primary'}`} href={newHomeRepoUrl()} target="_blank" rel="noreferrer" onClick={markCreated}>
              {t('Create {home} on GitHub', { home })}
            </a>
            {!created && <button className="btn link" onClick={markCreated}>{t('I already have it')}</button>}
          </div>
        </div>
        <div className="box-row stack">
          <span className="setup-task"><TaskMark done={false} /><strong>{t('Install the app on that repo only')}</strong> <Hint text={t('Chats you start later are added to the install by themselves.')} /></span>
          <p className="small muted setup-task-note">{tx('Choose {only}, pick {home}, then {install}.', { only: <strong>Only select repositories</strong>, home: <code>{home}</code>, install: <strong>Install</strong> })}</p>
          <div className="row">
            <a
              className={`btn${created ? ' primary' : ''}`}
              href={session.homeNotSelected ? session.installSettingsUrl() : installUrl()}
              target="_blank"
              rel="noreferrer"
              onClick={() => setOpened(true)}
            >
              {session.homeNotSelected ? t('Open install settings') : t('Install on GitHub')}
            </a>
          </div>
        </div>
        <div className="box-row row small muted">
          {opened ? <><span className="spinner" /> {t('Waiting for GitHub…')}</> : t('Continues by itself once installed')}
          <span className="spacer" />
          <button className="btn" onClick={() => session.recheckInstall()}>{t('Check now')}</button>
        </div>
      </div>
      <p className="muted small center">{tx('Signed in as {login}', { login: <strong>{session.login}</strong> })}</p>
    </Frame>
  );
}

export function NewIdentity({ session }: { session: Session }) {
  const { busy, error, run } = useAction();
  const [code, setCode] = useState<string>();
  const [typed, setTyped] = useState('');
  const last = code?.split('-').pop() ?? '';

  if (!code) {
    return (
      <Frame
        title={t(SETUP[1])}
        step={2}
        why={<>{t('A key made in this browser that proves who you are and locks your messages.')}{' '}
          <Hint text={tx('The public key goes to the public repo {id} so others can check it. An encrypted backup goes to your private repo {home}. The private half never reaches GitHub unencrypted.', { id: <span className="mono">{session.login}/keyhold-id</span>, home: <span className="mono">{session.login}/{session.homeRepo}</span> })} /></>}
      >
        <div className="box">
          <div className="box-body stack">
            <ErrorFlash error={error} />
            <button className="btn primary block" disabled={busy} onClick={() => run(async () => setCode(await session.createIdentity()))}>
              {busy ? <><span className="spinner" /> {t('Creating keys…')}</> : t('Create identity')}
            </button>
          </div>
        </div>
      </Frame>
    );
  }
  return (
    <Frame
      title={t(SETUP[2])}
      step={3}
      why={<>{t('It’s the only way back into your account, and nobody can reset it.')}{' '}
        <Hint text={t('You need it to use your account on another browser, or after clearing this one. A password manager is a good place.')} /></>}
    >
      <div className="box">
        <div className="box-body stack">
          <div className="code-box">{code}</div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => navigator.clipboard?.writeText(code)}>{t('Copy')}</button>
            {session.passkeysAvailable && (
              session.passkeyBackup
                ? <span className="label green">{t('Saved with a passkey')}</span>
                : <button className="btn" disabled={busy} onClick={() => run(() => session.addPasskeyBackup(code))}>{Icon.lock(14)} {t('Also save with a passkey')}</button>
            )}
            <Hint text={t('With a passkey (Touch ID, Face ID, Windows Hello or a password manager), a new browser gets your key without the code.')} />
          </div>
          <label className="field">
            {t('Type the last block to confirm')}
            <input className="input mono" value={typed} onChange={(e) => setTyped(e.target.value.toUpperCase())} placeholder={'XXXX'} maxLength={4} />
          </label>
          <ErrorFlash error={error} />
          <button className="btn primary block" disabled={typed.trim() !== last || busy} onClick={() => run(() => session.finishSetup())}>
            {t('Continue to chats')}
          </button>
        </div>
      </div>
    </Frame>
  );
}

export function Restore({ session }: { session: Session }) {
  const { busy, error, run } = useAction();
  const [code, setCode] = useState('');
  const [reset, setReset] = useState(false);
  return (
    <Frame title={t('Add this browser to your account')}>
      <div className="box">
        <div className="box-body stack">
          <p>{tx('Enter {login}’s recovery code.', { login: <strong>{session.login}</strong> })} <Hint text={t('This browser then joins your chats by itself. It can’t read messages sent before it joined.')} /></p>
          <ErrorFlash error={error} />
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => session.restoreIdentity(code));
            }}
          >
            <label className="field">
              {t('Recovery code')}
              <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" autoFocus />
            </label>
            <button className="btn primary block" disabled={busy || code.trim().length < 20}>
              {busy ? <><span className="spinner" /> {t('Opening backup…')}</> : t('Add this browser')}
            </button>
          </form>
          {session.passkeysAvailable && (
            <button className="btn block" disabled={busy} onClick={() => run(() => session.restoreWithPasskey())}>
              {Icon.lock(14)} {t('Use a passkey instead')}
            </button>
          )}
        </div>
      </div>
      {!reset ? (
        <p className="center"><button className="btn link" onClick={() => setReset(true)}>{t('Lost your recovery code and passkey?')}</button></p>
      ) : (
        <div className="box">
          <div className="box-header"><h3>{t('Reset your encryption key')}</h3></div>
          <div className="box-body">
            <ResetKeyForm session={session} onDone={() => location.reload()} />
          </div>
        </div>
      )}
    </Frame>
  );
}

/**
 * Reset the encryption key when the recovery code is lost. The GitHub account (the identity
 * people know) stays; only the key is new, so people invite it back the normal way.
 */
export function ResetKeyForm({ session, onDone }: { session: Session; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const [confirm, setConfirm] = useState('');
  return (
    <div className="stack">
      <div className="flash">
        <strong>{t('Still signed in on another browser, or have your passkey?')}</strong> {t('Use that instead. It has your key, so nothing is lost.')}
      </div>
      <p>
        {tx('{login} gets a new encryption key. Your GitHub account stays the same.', { login: <strong>{session.login}</strong> })}{' '}
        <Hint text={tx('Your public key in {id} and your encrypted backup in {home} are made again. You leave other people’s chat repos, and chats only you ran are deleted.', { id: <span className="mono">keyhold-id</span>, home: <span className="mono">{session.homeRepo}</span> })} />
      </p>
      <ul className="reset-costs">
        <li>{t('Your chats and contacts start empty.')}</li>
        <li>{t('People see a new key they can’t confirm. They have to invite you again.')}</li>
        <li>{t('Chats only you ran are deleted.')}</li>
      </ul>
      <label className="field">
        <span>{tx('Type {login} to confirm', { login: <code>{session.login}</code> })}</span>
        <input className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      <ErrorFlash error={error} />
      <button
        className="btn danger block"
        disabled={confirm.trim().toLowerCase() !== session.login || busy}
        onClick={() => run(async () => { await session.resetIdentity(); onDone(); })}
      >
        {busy ? <><span className="spinner" /> {t('Resetting…')}</> : t('Reset my encryption key')}
      </button>
    </div>
  );
}

/** This account's key was reset on another browser: this browser's key is dead. */
export function ResetElsewhere({ session }: { session: Session }) {
  const { busy, error, run } = useAction();
  return (
    <Frame title={t('Your key was reset')}>
      <div className="box">
        <div className="box-body stack">
          <p>{tx('{login}’s encryption key was reset on another browser, so this browser’s chats can’t be used any more.', { login: <strong>{session.login}</strong> })} <Hint text={t('If you didn’t do this, someone may have signed in to your GitHub account. Secure it on GitHub first.')} /></p>
          <ErrorFlash error={error} />
          <button className="btn primary block" disabled={busy} onClick={() => run(async () => { await session.forgetBrowser(); location.hash = ''; location.reload(); })}>
            {busy ? <span className="spinner" /> : t('Set up this browser again')}
          </button>
        </div>
      </div>
    </Frame>
  );
}

/** A to-do mark for a part of a step: an empty circle, then a green tick. */
function TaskMark({ done }: { done: boolean }) {
  return <span className={`task-mark${done ? ' done' : ''}`} aria-label={done ? t('Done') : undefined}>{done && Icon.check(12)}</span>;
}
