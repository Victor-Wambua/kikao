import type { RoomSummary, Snapshot } from '../engine/index.ts';
import { NetChip } from './NetChip.tsx';
import { Clock, Hash, Link, Person, Plus, Logo } from './icons.tsx';
import { ago } from './format.ts';

function RoomItem(props: { room: RoomSummary; active: boolean; online: boolean }) {
  const { room } = props;
  const unread = room.unread > 0;
  const preview = room.typing.length
    ? `${room.typing[0]} is typing…`
    : room.lastBody === null
      ? 'No messages yet'
      : `${room.lastMine ? 'You: ' : ''}${room.lastBody}`;
  return (
    <li>
      <a
        href={`#/r/${room.id}`}
        class={`room${props.active ? ' room-active' : ''}${unread ? ' room-unread' : ''}`}
        aria-current={props.active ? 'page' : undefined}
        data-room-id={room.id}
        data-testid="room-item"
      >
        <span class="room-glyph" aria-hidden="true">
          {room.kind === 'channel' ? (
            <Hash width={18} height={18} />
          ) : (
            <Person width={18} height={18} />
          )}
          {room.kind === 'dm' && props.online && <span class="presence" />}
        </span>
        <span class="room-main">
          <span class="room-top">
            <span class="room-title">{room.title}</span>
            {room.lastTs !== null && <span class="room-time">{ago(room.lastTs)}</span>}
          </span>
          <span class="room-bottom">
            <span class="room-preview">{preview}</span>
            {room.unsent > 0 && (
              <span class="room-unsent" title="Waiting to send">
                <Clock width={14} height={14} />
                <span class="sr-only">{room.unsent} waiting to send</span>
              </span>
            )}
            {unread && (
              <span class="badge" data-testid="unread-badge">
                {room.unread}
                <span class="sr-only"> unread</span>
              </span>
            )}
          </span>
        </span>
      </a>
    </li>
  );
}

export function Sidebar(props: {
  snap: Snapshot;
  activeId: string | null;
  onNetwork: () => void;
  networkOpen: boolean;
  onNewChannel: () => void;
  onNewDm: () => void;
  onInvite: () => void;
  onSignOut: () => void;
  onSaver: (on: boolean) => void;
  loaded: boolean;
}) {
  const { snap } = props;
  const channels = snap.rooms.filter((r) => r.kind === 'channel');
  const dms = snap.rooms.filter((r) => r.kind === 'dm');
  return (
    <nav class="sidebar" aria-label="Conversations">
      <header class="side-head">
        <a class="brand" href="#/" aria-label="Kikao home">
          <Logo size={32} />
          <span class="wordmark">Kikao</span>
        </a>
        <button
          type="button"
          class="icon-btn"
          aria-label="Invite people"
          onClick={props.onInvite}
          data-testid="invite-btn"
        >
          <Link />
        </button>
      </header>
      <div class="side-net">
        <NetChip snap={snap} onClick={props.onNetwork} expanded={props.networkOpen} />
      </div>

      <div class="side-scroll">
        {!props.loaded ? (
          <p class="muted pad">Opening your messages…</p>
        ) : (
          <>
            <section aria-labelledby="h-channels">
              <div class="section-head">
                <h2 id="h-channels">Channels</h2>
                <button
                  type="button"
                  class="icon-btn icon-btn-sm"
                  aria-label="Browse or create channels"
                  onClick={props.onNewChannel}
                  data-testid="channels-btn"
                >
                  <Plus width={18} height={18} />
                </button>
              </div>
              <ul class="rooms">
                {channels.map((r) => (
                  <RoomItem key={r.id} room={r} active={r.id === props.activeId} online={false} />
                ))}
              </ul>
            </section>
            <section aria-labelledby="h-dms">
              <div class="section-head">
                <h2 id="h-dms">Direct messages</h2>
                <button
                  type="button"
                  class="icon-btn icon-btn-sm"
                  aria-label="Start a direct message"
                  onClick={props.onNewDm}
                  data-testid="dm-btn"
                >
                  <Plus width={18} height={18} />
                </button>
              </div>
              {dms.length === 0 ? (
                <div class="empty-side">
                  <p class="muted">
                    Nobody here yet. Message someone directly, it stays between the two of you.
                  </p>
                  <button type="button" class="btn btn-quiet" onClick={props.onNewDm}>
                    Start a conversation
                  </button>
                </div>
              ) : (
                <ul class="rooms">
                  {dms.map((r) => (
                    <RoomItem
                      key={r.id}
                      room={r}
                      active={r.id === props.activeId}
                      online={r.members.some((m) => m.id !== snap.me.id && snap.online.has(m.id))}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      <footer class="side-foot">
        <div class="me">
          <span class="avatar" aria-hidden="true">
            {snap.me.name.slice(0, 1).toUpperCase()}
          </span>
          <span class="me-name" data-testid="me-name">
            {snap.me.name}
          </span>
        </div>
        <label class="switch switch-sm">
          <input
            type="checkbox"
            role="switch"
            checked={snap.dataSaver}
            onChange={(e) => props.onSaver(e.currentTarget.checked)}
          />
          <span>Data saver</span>
        </label>
        <button type="button" class="btn btn-quiet" onClick={props.onSignOut}>
          Sign out
        </button>
      </footer>
    </nav>
  );
}
