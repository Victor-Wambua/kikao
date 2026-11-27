import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatItem, LinkProfile } from '@kikao/client';
import type { Lab, Phone as PhoneState } from './lab.ts';

const LINKS: { id: LinkProfile; label: string }[] = [
  { id: 'normal', label: 'Normal' },
  { id: 'offline', label: 'Offline' },
  { id: '2g', label: '2G-like' },
  { id: 'flaky', label: 'Flaky' },
];

const kb = (n: number): string => (n < 1000 ? `${n} B` : `${(n / 1000).toFixed(1)} kB`);
const clock = (ts: number): string =>
  new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function statusText(item: ChatItem): string {
  const seq = item.seq === null ? '' : ` #${item.seq}`;
  switch (item.status) {
    case 'sending':
      return 'Sending: waiting for the server';
    case 'failed':
      return `Refused (${item.failure ?? 'error'})`;
    case 'sent':
      return `Sent${seq}`;
    case 'delivered':
      return `Delivered${seq}`;
    case 'read':
      return `Read${seq}`;
    default:
      return '';
  }
}

export function Phone({
  lab,
  phone,
  names,
}: {
  lab: Lab;
  phone: PhoneState;
  names: Map<string, string>;
}) {
  const snap = lab.snapshot(phone.id);
  const room = snap.rooms.find((r) => r.id === lab.general);
  const items =
    snap.ready || phone.engine.items(lab.general).length > 0 ? phone.engine.items(lab.general) : [];
  const [draft, setDraft] = useState('');
  const [hint, setHint] = useState('');
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const name = phone.user.name;
  const uid = `p-${name.toLowerCase()}`;

  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items.length, snap.link]);

  const now = Date.now();
  const retryIn =
    snap.retryAt !== null ? Math.max(0, Math.ceil((snap.retryAt - now) / 1000)) : null;
  const linkLabel =
    snap.link === 'online'
      ? 'Online'
      : snap.link === 'connecting'
        ? 'Connecting'
        : retryIn !== null && phone.profile !== 'offline'
          ? `Offline, retrying in ${retryIn} s`
          : 'Offline';

  const submit = (e: Event) => {
    e.preventDefault();
    const res = lab.send(phone.id, draft);
    if (!res.ok) {
      setHint(
        res.reason === 'too_long'
          ? 'That message is too long. Shorten it.'
          : 'Type a message first.',
      );
      return;
    }
    setHint('');
    setDraft('');
    stick.current = true;
  };

  const st = snap.stats;
  return (
    <section class="phone" aria-labelledby={`${uid}-h`}>
      <header class="phone-head">
        <div>
          <h3 id={`${uid}-h`}>{name}</h3>
          <p class="room-name">#general</p>
        </div>
        <p class={`link link-${snap.link}`} data-testid={`link-${name}`}>
          <span class="dot" aria-hidden="true" />
          {linkLabel}
        </p>
      </header>

      <div
        class="chat"
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-label={`Messages on ${name}'s phone, #general`}
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {items.length === 0 && <p class="empty">No messages yet.</p>}
        <ol class="msgs">
          {items.map((it) => (
            <li key={it.key} class={it.mine ? 'msg mine' : 'msg'} data-status={it.status ?? ''}>
              <div class="bubble">
                {!it.mine && <span class="who">{names.get(it.from) ?? 'Someone'}</span>}
                <span class="body">{it.body}</span>
              </div>
              <p class="meta">
                <span>{clock(it.ts)}</span>
                {it.mine && <span class={`st st-${it.status}`}>{statusText(it)}</span>}
              </p>
            </li>
          ))}
        </ol>
        {room && room.typing.length > 0 && <p class="typing">{room.typing.join(', ')} typing</p>}
      </div>

      <form class="composer" onSubmit={submit}>
        <label class="sr" for={`${uid}-in`}>
          Message from {name}
        </label>
        <input
          id={`${uid}-in`}
          type="text"
          autocomplete="off"
          maxLength={2000}
          placeholder="Write a message"
          value={draft}
          aria-describedby={hint ? `${uid}-hint` : undefined}
          aria-invalid={hint ? 'true' : undefined}
          onInput={(e) => {
            setDraft(e.currentTarget.value);
            if (hint) setHint('');
            lab.typing(phone.id, e.currentTarget.value !== '');
          }}
          onBlur={() => lab.typing(phone.id, false)}
        />
        <button type="submit" class="btn primary">
          Send
        </button>
        {hint && (
          <p class="hint" id={`${uid}-hint`}>
            {hint}
          </p>
        )}
      </form>

      <p class="outbox" data-testid={`outbox-${name}`}>
        Outbox: <strong>{snap.unsent}</strong> waiting to send
        {snap.unsent > 0 && snap.link !== 'online' ? ' (kept on this device)' : ''}
      </p>

      <fieldset class="net">
        <legend>Network for {name}</legend>
        <div class="seg" role="radiogroup" aria-label={`Link quality for ${name}`}>
          {LINKS.map((l) => (
            <label key={l.id} class={phone.profile === l.id ? 'on' : ''}>
              <input
                type="radio"
                name={`${uid}-link`}
                value={l.id}
                checked={phone.profile === l.id}
                onChange={() => lab.setProfile(phone.id, l.id)}
              />
              <span>{l.label}</span>
            </label>
          ))}
        </div>
        <div class="row">
          <label for={`${uid}-loss`}>Extra packet loss</label>
          <output for={`${uid}-loss`}>{Math.round(phone.wire.loss * 100)}%</output>
        </div>
        <input
          id={`${uid}-loss`}
          class="range"
          type="range"
          min="0"
          max="80"
          step="10"
          value={Math.round(phone.wire.loss * 100)}
          onChange={(e) => lab.setLoss(phone.id, Number(e.currentTarget.value) / 100)}
        />
        <label class="check">
          <input
            type="checkbox"
            checked={phone.wire.dropAcks}
            onChange={(e) => lab.setDropAcks(phone.id, e.currentTarget.checked)}
          />
          <span>Drop the server’s acknowledgements</span>
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={phone.saver}
            onChange={(e) => lab.setSaver(phone.id, e.currentTarget.checked)}
          />
          <span>Data saver</span>
        </label>
        <button type="button" class="btn" onClick={() => void lab.restart(phone.id)}>
          Restart the app
        </button>
      </fieldset>

      <dl class="stats" aria-label={`Data use for ${name}`}>
        <div>
          <dt>Sent</dt>
          <dd data-testid={`sent-${name}`}>{kb(st.bytesOut)}</dd>
        </div>
        <div>
          <dt>Received</dt>
          <dd>{kb(st.bytesIn)}</dd>
        </div>
        <div>
          <dt>Resends</dt>
          <dd>{st.resends}</dd>
        </div>
        <div>
          <dt>Frames lost</dt>
          <dd data-testid={`lost-${name}`}>{st.simDropped + phone.wireLost}</dd>
        </div>
        <div>
          <dt>Reconnects</dt>
          <dd>{st.reconnects}</dd>
        </div>
        <div>
          <dt>Round trip</dt>
          <dd>{st.rttMs === null ? 'n/a' : `${Math.round(st.rttMs)} ms`}</dd>
        </div>
      </dl>
    </section>
  );
}
