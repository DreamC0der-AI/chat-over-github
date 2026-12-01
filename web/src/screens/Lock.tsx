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
  const { busy, doing, error, run } = useAction();
  const [pinOpen, setPinOpen] = useState(false);
  const l = session.lock;
  const kind = l?.kind ?? 'off';
  const methods = [
    { id: 'off', name: t('Off'), sub: t('Opens right away'), icon: Icon.unlock(18), pick: () => run(() => session.removeLock(), 'off') },
    {
      id: 'passkey',
      name: t('Passkey'),
      sub: !session.passkeysAvailable ? t('Not on this browser') : kind === 'passkey' && !session.lockEncrypts ? t('Locks only') : t('Locks and encrypts'),
      icon: Icon.key(18),
      disabled: !session.passkeysAvailable,
      pick: () => run(() => session.setPasskeyLock(), 'passkey'),
    },
    { id: 'pin', name: t('PIN'), sub: t('Locks only'), icon: Icon.keypad(18), pick: () => setPinOpen(true) },
  ] as const;
  const note =
    kind === 'pin' ? t('A PIN only hides the app. It doesn’t encrypt this browser’s data.')
    : kind === 'passkey' && session.lockEncrypts ? t('This browser’s keys and messages are encrypted.')
    : kind === 'passkey' ? t('This passkey can’t encrypt, so it only hides the app.')
    : undefined;
  return (
    <section className="box">
      <div className="box-header">
        <h3>{t('Lock')}</h3>
        <Hint text={t('Locks Chat over GitHub on this browser when it isn’t used for a while. While it is locked, it only checks whether something new arrived. A passkey that supports it also encrypts what this browser keeps; your recovery code opens it too.')} />
        <span className="spacer" />
        {l && (
          <button className="btn small ghost" disabled={busy} onClick={() => run(async () => { if (await session.lockNow()) location.reload(); })}>
            {Icon.lock(12)} Lock now
          </button>
        )}
      </div>
      <ErrorFlash error={error} />
      <div className="box-body stack">
        <div className="lock-methods" role="radiogroup" aria-label={t('Lock with')}>
          {methods.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={kind === m.id}
              className={`lock-method${kind === m.id ? ' on' : ''}`}
              disabled={busy || ('disabled' in m && m.disabled)}
              onClick={() => { if (kind !== m.id) m.pick(); }}
            >
              <span className="lock-method-icon">{doing === m.id ? <span className="spinner" /> : m.icon}</span>
              <span className="lock-method-name">{m.name}</span>
              <span className="lock-method-sub">{m.sub}</span>
            </button>
          ))}
        </div>
        {note && (
          <div className={`lock-note${kind === 'passkey' && session.lockEncrypts ? ' good' : ''}`}>
            {kind === 'passkey' && session.lockEncrypts ? Icon.check(14) : Icon.info()}
            <span>{note}</span>
            {kind === 'pin' && <button className="btn link" disabled={busy} onClick={() => setPinOpen(true)}>{t('Change PIN')}</button>}
          </div>
        )}
      </div>
      {l && (
        <div className="box-row kv">
          <span id="lock-idle">{t('Lock after')}</span>
          <div className="segmented" role="radiogroup" aria-labelledby="lock-idle">
            {IDLE_CHOICES.map((c) => (
              <button
                key={c.ms}
                type="button"
                role="radio"
                aria-checked={session.lockIdleMs === c.ms}
                className={session.lockIdleMs === c.ms ? 'on' : ''}
                disabled={busy}
                onClick={() => run(() => session.setLockIdle(c.ms))}
              >
                {tr(c.label)}
              </button>
            ))}
          </div>
        </div>
      )}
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
