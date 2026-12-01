import { useState } from 'react';
import type { Session } from '../lib/session';
import { IDLE_CHOICES, validPin } from '../lib/lock';
import { forgetAvatars } from '../lib/avatars';
import { signOut } from '../lib/auth';
import { ask, ErrorFlash, Hint, Icon, Modal, useAction } from '../ui';
import { t, tr } from '../i18n';

/** The app is locked: a passkey or PIN opens it, the recovery code too. */
export function Locked({ session }: { session: Session }) {
  const { busy, error, run } = useAction();
  const [pin, setPin] = useState('');
  const [useCode, setUseCode] = useState(false);
  const [code, setCode] = useState('');
  const l = session.lock!;
  const passkey = l.kind === 'passkey';

  return (
    <div className="page">
      <div className="narrow">
        <div className="center stack" style={{ alignItems: 'center', marginTop: 48 }}>
          <span className="logo big">{Icon.logo()}</span>
          <h2>{t('Locked')}</h2>
          <p className="muted">{session.login}</p>
          {session.lockedNew && <span className="label blue" role="status">{t('Something new')}</span>}
        </div>
        <div className="box">
          <div className="box-body stack">
            <ErrorFlash error={error} />
            {!useCode && passkey && (
              <button className="btn primary block" disabled={busy} onClick={() => run(() => session.unlockWithPasskey())}>
                {busy ? <span className="spinner" /> : <>{Icon.lock(14)} {t('Unlock with passkey')}</>}
              </button>
            )}
            {!useCode && !passkey && (
              <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(async () => { try { await session.unlockWithPin(pin); } finally { setPin(''); } }); }}>
                <input className="input pin" type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} placeholder={t('PIN')} aria-label={t('PIN')} autoFocus />
                <button className="btn primary block" disabled={busy || !validPin(pin)}>{busy ? <span className="spinner" /> : t('Unlock')}</button>
              </form>
            )}
            {useCode && (
              <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(() => session.unlockWithCode(code)); }}>
                <input className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('Recovery code')} aria-label={t('Recovery code')} autoFocus />
                <button className="btn primary block" disabled={busy || code.trim().length < 20}>{busy ? <span className="spinner" /> : t('Unlock')}</button>
              </form>
            )}
          </div>
        </div>
        <p className="center small">
          {session.codeUnlocks && (
            <button className="btn link" onClick={() => setUseCode(!useCode)}>
              {useCode ? (passkey ? t('Use your passkey') : t('Use your PIN')) : passkey ? t('Use your recovery code') : t('Forgot your PIN?')}
            </button>
          )}
          {' '}
          <button className="btn link muted" onClick={() => { forgetAvatars(); signOut(); location.hash = ''; location.reload(); }}>{t('Sign out')}</button>
          {' '}
          <button
            className="btn link muted"
            onClick={() => run(async () => {
              if (!(await ask({ title: t('Forget this browser?'), body: t('Its keys and message history are deleted. You need your recovery code to use this account here again.'), confirm: t('Forget this browser'), danger: true }))) return;
              await session.forgetBrowser();
              forgetAvatars();
              signOut();
              location.hash = '';
              location.reload();
            })}
          >
            {t('Forget this browser')}
          </button>
        </p>
      </div>
    </div>
  );
}

/** Settings > Privacy: how the app locks on this browser. */
export function LockBox({ session }: { session: Session }) {
  const { busy, error, run } = useAction();
  const [pinOpen, setPinOpen] = useState(false);
  const l = session.lock;
  const state = !l ? t('Off') : l.kind === 'pin' ? t('PIN') : t('Passkey');
  return (
    <section className="box">
      <div className="box-header">
        <h3>{t('Lock')}</h3>
        <Hint text={t('Locks Chat over GitHub on this browser when it isn’t used for a while. While it is locked, it only checks whether something new arrived. A passkey that supports it also encrypts what this browser keeps; your recovery code opens it too.')} />
        <span className="spacer" />
        <span className={`label${l ? ' green' : ''}`}>{state}</span>
      </div>
      <ErrorFlash error={error} />
      {l?.kind === 'pin' && <div className="box-row small muted">{t('A PIN only hides the app. It doesn’t encrypt this browser’s data.')}</div>}
      {l?.kind === 'passkey' && !session.lockEncrypts && <div className="box-row small muted">{t('This passkey can’t encrypt, so it only hides the app.')}</div>}
      {l?.kind === 'passkey' && session.lockEncrypts && <div className="box-row small muted">{t('This browser’s keys and messages are encrypted.')}</div>}
      {l && (
        <div className="box-row kv">
          <label htmlFor="lock-idle">{t('Lock after')}</label>
          <select id="lock-idle" className="input select-inline" value={session.lockIdleMs} onChange={(e) => run(() => session.setLockIdle(Number(e.target.value)))}>
            {IDLE_CHOICES.map((c) => <option key={c.ms} value={c.ms}>{tr(c.label)}</option>)}
          </select>
        </div>
      )}
      <div className="box-row row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {session.passkeysAvailable && l?.kind !== 'passkey' && (
          <button className="btn primary" disabled={busy} onClick={() => run(() => session.setPasskeyLock())}>{busy ? <span className="spinner" /> : t('Use a passkey')}</button>
        )}
        {l?.kind !== 'pin' && <button className="btn" disabled={busy} onClick={() => setPinOpen(true)}>{l ? t('Use a PIN instead') : t('Use a PIN')}</button>}
        {l?.kind === 'pin' && <button className="btn" disabled={busy} onClick={() => setPinOpen(true)}>{t('Change PIN')}</button>}
        {l && <button className="btn" disabled={busy} onClick={() => run(async () => { if (await session.lockNow()) location.reload(); })}>{t('Lock now')}</button>}
        {l && <button className="btn danger" disabled={busy} onClick={() => run(() => session.removeLock())}>{t('Turn off')}</button>}
      </div>
      {pinOpen && <PinModal session={session} onClose={() => setPinOpen(false)} />}
    </section>
  );
}

function PinModal({ session, onClose }: { session: Session; onClose: () => void }) {
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const { busy, error, run } = useAction();
  const ok = validPin(pin) && pin === again;
  return (
    <Modal title={t('Set a PIN')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok) void run(async () => { await session.setPinLock(pin); onClose(); }); }}>
        <p className="small muted">{t('4 to 12 digits. A PIN only hides the app; someone with this computer could still read its data.')}</p>
        <input className="input pin" type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} placeholder={t('PIN')} aria-label={t('New PIN')} autoFocus />
        <input className="input pin" type="password" inputMode="numeric" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value.replace(/\D/g, ''))} placeholder={t('PIN again')} aria-label={t('New PIN again')} />
        <ErrorFlash error={error} />
        <button className="btn primary block" disabled={busy || !ok}>{busy ? <span className="spinner" /> : t('Set PIN')}</button>
      </form>
    </Modal>
  );
}
