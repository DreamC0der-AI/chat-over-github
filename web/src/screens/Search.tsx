import { useEffect, useRef, useState } from 'react';
import { snippet, type Piece } from '../lib/search';
import { loginFrom, type Convo, type SearchHit, type SearchResult, type Session } from '../lib/session';
import { Avatar, GroupAvatar, Icon, timeLabel } from '../ui';
import { openInChat } from './search-nav';
import { t } from '../i18n';

/** Text with the matched parts marked. */
export function Marked({ pieces }: { pieces: Piece[] }) {
  return <>{pieces.map((p, i) => (p.hit ? <mark key={i} className="hl">{p.text}</mark> : <span key={i}>{p.text}</span>))}</>;
}

/** Search results for `q`, read again (from this browser) when new messages arrive. */
export function useSearch(session: Session, q: string, only?: string) {
  const [state, setState] = useState<{ q: string; results: SearchResult[] }>();
  const v = session.getVersion();
  useEffect(() => {
    if (!q.trim()) {
      setState(undefined);
      session.endSearch();
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void session.searchMessages(q, only).then(
        (results) => alive && setState({ q, results }),
        () => alive && setState({ q, results: [] }),
      );
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, only, v]);
  // While locked nothing is read; leaving search forgets what it read.
  useEffect(() => () => session.endSearch(), []);
  return { results: state?.results ?? [], searched: state?.q === q, stale: !!state && state.q !== q };
}

const who = (session: Session, h: SearchHit, dm: boolean) => (h.m.mine ? t('You') : dm ? undefined : `@${loginFrom(h.m.from)}`);

/** How many hits each chat shows in the chat list before "Show all". */
const PER_CHAT = 3;

/** The "Messages" part of the chat list while searching: hits grouped by chat. */
export function MessageResults({ session, results, q }: { session: Session; results: SearchResult[]; q: string }) {
  return (
    <>
      {results.map(({ convo, hits }) => (
        <li key={convo.key} className="search-group">
          <div className="search-chat">
            <ChatIcon c={convo} />
            <span className="search-chat-name">{convo.title}</span>
            <span className="search-count">{hits.length}</span>
          </div>
          {hits.slice(0, PER_CHAT).map((h) => (
            <button key={`${h.m.groupId}/${h.m.id}`} className="search-hit" onClick={() => openInChat(convo.key, { id: h.m.id })}>
              <HitLine session={session} h={h} dm={convo.dm} />
            </button>
          ))}
          {hits.length > PER_CHAT && (
            <button className="search-more" onClick={() => openInChat(convo.key, { q })}>
              {t('Show all {n}', { n: hits.length })}
            </button>
          )}
        </li>
      ))}
    </>
  );
}

function ChatIcon({ c }: { c: Convo }) {
  return c.dm ? <Avatar name={c.title} login={c.peer ? loginFrom(c.peer) : undefined} size="xs" /> : <GroupAvatar id={c.key} picture={c.avatar} size="xs" />;
}

function HitLine({ session, h, dm }: { session: Session; h: SearchHit; dm: boolean }) {
  const by = who(session, h, dm);
  return (
    <>
      <span className="hit-text">
        {by && <span className="hit-who">{by}: </span>}
        <Marked pieces={snippet(h.text, h.ranges)} />
      </span>
      <span className="hit-time">{timeLabel(h.m.ts)}</span>
    </>
  );
}

/**
 * The search bar of one chat, under its header. Typing lists the matches; picking one shows it
 * in the chat, and the arrows step to the next older or newer one.
 */
export function ChatSearch({ session, convo, initial, onJump, onClose }: {
  session: Session;
  convo: Convo;
  initial: string;
  onJump: (id: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState(initial);
  const [open, setOpen] = useState(true);
  const [at, setAt] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const { results, searched, stale } = useSearch(session, q, convo.key);
  const hits = results[0]?.hits ?? [];

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [initial]);
  useEffect(() => setAt(-1), [q]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const show = (i: number) => {
    const h = hits[i];
    if (!h) return;
    setAt(i);
    setOpen(false);
    onJump(h.m.id);
  };
  // Hits are newest first: "older" moves down the list.
  const step = (d: 1 | -1) => show(at < 0 ? 0 : Math.min(hits.length - 1, Math.max(0, at + d)));

  return (
    <div className="chat-search" role="search">
      <div className="chat-search-bar">
        <div className="search">
          {Icon.search()}
          <label className="sr" htmlFor="chat-q">{t('Search in this chat')}</label>
          <input
            id="chat-q"
            ref={input}
            type="search"
            placeholder={t('Search in this chat')}
            value={q}
            autoComplete="off"
            role="combobox"
            aria-expanded={open && !!q.trim()}
            aria-controls="chat-hits"
            aria-activedescendant={open && at >= 0 ? `hit-${at}` : undefined}
            onChange={(e) => {
              setQ(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                if (open && q.trim()) setOpen(false);
                else onClose();
              } else if (e.key === 'ArrowDown' && open) {
                e.preventDefault();
                setAt((i) => Math.min(hits.length - 1, i + 1));
              } else if (e.key === 'ArrowUp' && open) {
                e.preventDefault();
                setAt((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (open) show(at < 0 ? 0 : at);
                else step(e.shiftKey ? -1 : 1);
              }
            }}
          />
        </div>
        {q.trim() && searched && (
          <span className="chat-search-count small muted" role="status">
            {hits.length ? (at >= 0 ? t('{i} of {n}', { i: at + 1, n: hits.length }) : hits.length === 1 ? t('1 result') : t('{n} results', { n: hits.length })) : t('No results')}
          </span>
        )}
        <button className="btn icon ghost" aria-label={t('Older match')} title={t('Older match')} disabled={!hits.length || at >= hits.length - 1} onClick={() => step(1)}>{Icon.chevron('up')}</button>
        <button className="btn icon ghost" aria-label={t('Newer match')} title={t('Newer match')} disabled={!hits.length || at <= 0} onClick={() => step(-1)}>{Icon.chevron('down')}</button>
        <button className="btn icon ghost" aria-label={t('Close search')} title={t('Close search')} onClick={onClose}>{Icon.close()}</button>
      </div>
      {open && q.trim() && searched && hits.length > 0 && (
        <ul className={`chat-hits${stale ? ' stale' : ''}`} id="chat-hits" role="listbox" aria-label={t('Matches')} ref={list}>
          {hits.map((h, i) => (
            <li key={`${h.m.groupId}/${h.m.id}`} id={`hit-${i}`} role="option" aria-selected={i === at}>
              <button className="search-hit" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => show(i)}>
                <HitLine session={session} h={h} dm={convo.dm} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
