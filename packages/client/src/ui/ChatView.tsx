import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChatEngine, ChatItem, RoomSummary, Snapshot } from '../engine/index.ts';
import { Bubble } from './Bubble.tsx';
import { NetChip } from './NetChip.tsx';
import { ArrowDown, Back, Hash, Person, Send } from './icons.tsx';
import { dayLabel, sameDay } from './format.ts';

const GROUP_GAP_MS = 5 * 60_000;
const MAX_CHARS = 2000;

interface Row {
  kind: 'day' | 'msg';
  key: string;
  label?: string;
  item?: ChatItem;
  showAuthor?: boolean;
  grouped?: boolean;
  showCaption?: boolean;
}

function layout(items: ChatItem[], isChannel: boolean): Row[] {
  const rows: Row[] = [];
  let prev: ChatItem | undefined;
  const lastMine = [...items].reverse().find((i) => i.mine);
  for (const item of items) {
    if (!prev || !sameDay(prev.ts, item.ts)) {
      rows.push({ kind: 'day', key: `day-${item.ts}-${item.key}`, label: dayLabel(item.ts) });
      prev = undefined;
    }
    const grouped = !!prev && prev.from === item.from && item.ts - prev.ts < GROUP_GAP_MS;
    rows.push({
      kind: 'msg',
      key: item.key,
      item,
      grouped,
      showAuthor: !item.mine && isChannel && !grouped,
      showCaption: item === lastMine,
    });
    prev = item;
  }
  return rows;
}

export function ChatView(props: {
  engine: ChatEngine;
  snap: Snapshot;
  room: RoomSummary;
  draft: string;
  onDraft: (v: string) => void;
  onBack: () => void;
  onOpenNetwork: () => void;
  networkOpen: boolean;
  wide: boolean;
}) {
  const { engine, snap, room } = props;
  const names = useMemo(() => new Map(room.members.map((m) => [m.id, m.name])), [room.members]);
  const items = useMemo(() => engine.items(room.id), [engine, room.id, snap.version]);
  const rows = useMemo(() => layout(items, room.kind === 'channel'), [items, room.kind]);

  const listRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const restore = useRef<{ height: number; first: string } | null>(null);
  const lastKey = useRef<string>('');
  const [below, setBelow] = useState(0);
  const [error, setError] = useState('');

  const isNearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 80;

  // Entering a room: start at the bottom, and put focus somewhere meaningful.
  useEffect(() => {
    stick.current = true;
    lastKey.current = '';
    setBelow(0);
    setError('');
    if (props.wide) taRef.current?.focus();
    else headingRef.current?.focus();
  }, [room.id]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const first = items[0]?.key ?? '';
    const last = items[items.length - 1];
    if (restore.current && restore.current.first !== first) {
      // Older messages were prepended: keep the reading position steady.
      el.scrollTop += el.scrollHeight - restore.current.height;
      restore.current = null;
    } else if (last && last.key !== lastKey.current) {
      if (stick.current || last.mine) {
        el.scrollTop = el.scrollHeight;
        setBelow(0);
      } else if (lastKey.current !== '') {
        setBelow((n) => n + 1);
      }
    }
    lastKey.current = last?.key ?? '';
  }, [items]);

  // Mark as read only while the person can actually see the newest messages.
  useEffect(() => {
    const mark = () => {
      if (document.visibilityState === 'visible' && stick.current) engine.markRead(room.id);
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [engine, room.id, snap.version]);

  const submit = () => {
    const res = engine.send(room.id, props.draft);
    if (res.ok) {
      props.onDraft('');
      setError('');
      stick.current = true;
      const ta = taRef.current;
      if (ta) ta.style.height = '';
    } else if (res.reason === 'too_long') {
      setError(`Keep it under ${MAX_CHARS} characters.`);
    }
    taRef.current?.focus();
  };

  const subtitle = room.typing.length
    ? `${room.typing.join(', ')} ${room.typing.length > 1 ? 'are' : 'is'} typing…`
    : room.kind === 'dm'
      ? snap.dataSaver
        ? 'Presence paused by data saver'
        : room.peerOnline
          ? 'Online'
          : 'Offline'
      : `${room.members.length} ${room.members.length === 1 ? 'member' : 'members'}`;

  return (
    <section class="chat" aria-label={`Conversation: ${room.title}`}>
      <header class="chat-head">
        {!props.wide && (
          <button
            type="button"
            class="icon-btn"
            aria-label="Back to conversations"
            onClick={props.onBack}
          >
            <Back />
          </button>
        )}
        <span class="room-glyph" aria-hidden="true">
          {room.kind === 'channel' ? (
            <Hash width={18} height={18} />
          ) : (
            <Person width={18} height={18} />
          )}
        </span>
        <div class="chat-title">
          <h2 tabIndex={-1} ref={headingRef}>
            {room.title}
          </h2>
          <p class="muted small" data-testid="room-subtitle">
            {subtitle}
          </p>
        </div>
        <NetChip snap={snap} onClick={props.onOpenNetwork} expanded={props.networkOpen} />
      </header>

      {snap.link !== 'online' && (
        <p class="banner" role="status" data-testid="offline-banner">
          {snap.link === 'connecting' ? 'Connecting… ' : "You're offline. "}
          {snap.unsent > 0
            ? `${snap.unsent} message${snap.unsent === 1 ? ' is' : 's are'} saved on this device and will send when you reconnect.`
            : 'Messages you write are saved on this device and will send when you reconnect.'}
        </p>
      )}

      <div
        class="log"
        ref={listRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label={`Messages in ${room.title}`}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = isNearBottom(el);
          if (stick.current) {
            setBelow(0);
            engine.markRead(room.id);
          }
        }}
      >
        {room.hasEarlier && (
          <button
            type="button"
            class="btn btn-quiet earlier"
            onClick={() => {
              const el = listRef.current;
              if (el) restore.current = { height: el.scrollHeight, first: items[0]?.key ?? '' };
              engine.loadEarlier(room.id);
            }}
            disabled={snap.link !== 'online'}
          >
            {snap.link === 'online'
              ? 'Load earlier messages'
              : 'Earlier messages need a connection'}
          </button>
        )}
        {rows.length === 0 ? (
          <div class="empty">
            <div class="empty-art" aria-hidden="true">
              <svg viewBox="0 0 120 80" width="120" height="80">
                <circle cx="40" cy="40" r="22" fill="var(--accent-soft)" />
                <circle cx="78" cy="44" r="18" fill="var(--sunken)" stroke="var(--line)" />
                <circle cx="40" cy="36" r="4" fill="var(--accent)" />
                <circle cx="78" cy="40" r="3.5" fill="var(--ink-3)" />
              </svg>
            </div>
            <h3>
              {room.kind === 'dm'
                ? `Start the conversation with ${room.title}`
                : `Welcome to ${room.title}`}
            </h3>
            <p class="muted">
              Say hello. Messages you write while offline are kept on this device and sent for you
              when the connection returns, exactly once.
            </p>
          </div>
        ) : (
          <ol class="msgs">
            {rows.map((r) =>
              r.kind === 'day' ? (
                <li key={r.key} class="day" aria-hidden="false">
                  <span>{r.label}</span>
                </li>
              ) : (
                <Bubble
                  key={r.key}
                  item={r.item as ChatItem}
                  author={names.get((r.item as ChatItem).from) ?? 'Someone'}
                  showAuthor={r.showAuthor === true}
                  grouped={r.grouped === true}
                  showCaption={r.showCaption === true}
                  onDiscard={(k) => engine.discard(k)}
                />
              ),
            )}
          </ol>
        )}
      </div>

      {below > 0 && (
        <button
          type="button"
          class="pill"
          onClick={() => {
            const el = listRef.current;
            if (el) el.scrollTop = el.scrollHeight;
            stick.current = true;
            setBelow(0);
            engine.markRead(room.id);
          }}
        >
          <ArrowDown width={16} height={16} /> {below} new message{below === 1 ? '' : 's'}
        </button>
      )}

      <form
        class="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {error && (
          <p class="field-error" role="alert">
            {error}
          </p>
        )}
        <div class="composer-row">
          <label class="sr-only" for="composer">
            Message {room.title}
          </label>
          <textarea
            id="composer"
            ref={taRef}
            rows={1}
            class="input"
            value={props.draft}
            maxLength={MAX_CHARS + 200}
            enterkeyhint="send"
            placeholder={
              snap.link === 'online'
                ? `Message ${room.title}`
                : 'Write now, it sends when you reconnect'
            }
            onInput={(e) => {
              const ta = e.currentTarget;
              props.onDraft(ta.value);
              ta.style.height = 'auto';
              ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
              if (ta.value.trim()) engine.setTyping(room.id, true);
              else engine.setTyping(room.id, false);
            }}
            onBlur={() => engine.setTyping(room.id, false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            data-testid="composer"
          />
          <button type="submit" class="send" aria-label="Send message" data-testid="send">
            <Send />
          </button>
        </div>
        {props.draft.length > 1500 && (
          <p class="muted small counter" aria-live="polite">
            {props.draft.length} / {MAX_CHARS}
          </p>
        )}
      </form>
    </section>
  );
}
