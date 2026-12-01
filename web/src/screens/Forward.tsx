import { useMemo, useState } from 'react';
import type { Group } from 'keyhold/chat';
import { findAll, foldQuery } from '../lib/search';
import { describeError, loginFrom, previewText, type MsgRecord, type Session } from '../lib/session';
import { Avatar, GroupAvatar, Icon, Modal, toast } from '../ui';
import { t, tPreview } from '../i18n';

/** Pick chats to forward a message to. Each gets its own copy, marked as forwarded. */
export function ForwardModal({ session, m, from, onClose }: { session: Session; m: MsgRecord; from?: Group; onClose: () => void }) {
  const v = session.getVersion();
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const all = useMemo(() => session.forwardTargets(), [v]);
  const fq = foldQuery(q);
  const shown = fq ? all.filter((c) => findAll(c.title, fq).length) : all;
  const toggle = (key: string) => setPicked((p) => (p.includes(key) ? p.filter((k) => k !== key) : [...p, key]));
  const send = async () => {
    const to = all.filter((c) => picked.includes(c.key)).map((c) => c.live!);
    if (!to.length) return;
    setBusy(true);
    try {
      // A file is downloaded here first; then each copy shows in its chat as it goes (with Retry if it fails there).
      if (m.kind === 'attachment') {
        if (!from || !m.file) throw new Error('This file is no longer available.');
        await session.fetchFile(from, m.file);
      }
      const going = session.forward(m, from, to);
      onClose();
      toast(to.length === 1 ? t('Forwarded to {name}', { name: all.find((c) => c.key === picked[0])!.title }) : t('Forwarded to {n} chats', { n: to.length }));
      await going;
    } catch (e) {
      setBusy(false);
      toast(describeError(e));
    }
  };
  return (
    <Modal title={t('Forward to')} onClose={onClose} className="forward-modal">
      <div className="forward-preview">
        <span className="forward-preview-icon">{Icon.forward(14)}</span>
        <span className="forward-preview-text">{tPreview(previewText(m))}</span>
      </div>
      <div className="search forward-search">
        {Icon.search()}
        <label className="sr" htmlFor="fwd-q">{t('Search chats')}</label>
        <input id="fwd-q" type="search" placeholder={t('Search')} value={q} autoComplete="off" autoFocus onChange={(e) => setQ(e.target.value)} />
      </div>
      {shown.length ? (
        <ul className="picker-list forward-list" role="listbox" aria-label={t('Chats')} aria-multiselectable="true">
          {shown.map((c) => {
            const on = picked.includes(c.key);
            return (
              <li key={c.key} role="option" aria-selected={on}>
                <button type="button" className={`picker-item${on ? ' on' : ''}`} disabled={busy} onClick={() => toggle(c.key)}>
                  {c.dm ? <Avatar name={c.title} login={c.peer ? loginFrom(c.peer) : undefined} size="sm" /> : <GroupAvatar id={c.key} picture={c.avatar} size="sm" />}
                  <span className="name">{c.title}</span>
                  <span className="picker-mark">{on && Icon.check(14)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="muted forward-empty">{all.length ? t('No results') : t('No chats to forward to')}</p>}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>{t('Cancel')}</button>
        <button className="btn primary" disabled={busy || !picked.length} onClick={() => void send()}>
          {busy ? <><span className="spinner" /> {t('Forwarding…')}</> : picked.length > 1 ? t('Forward to {n} chats', { n: picked.length }) : t('Forward')}
        </button>
      </div>
    </Modal>
  );
}
