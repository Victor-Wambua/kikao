import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ChatEngine } from '../engine/index.ts';
import type { LinkProfile } from '../engine/index.ts';
import { browserSocket } from '../app/browser-socket.ts';
import { IdbStorage } from '../app/idb.ts';
import { MemoryStorage } from '../engine/memory-storage.ts';
import { go, loadSettings, saveSettings } from '../app/state.ts';
import type { Route, StoredSession } from '../app/state.ts';
import { ChatView } from './ChatView.tsx';
import { ChannelsDialog, DmDialog, InviteDialog } from './Dialogs.tsx';
import { NetworkPanel } from './NetworkPanel.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Logo } from './icons.tsx';
import { useMedia, useSnapshot } from './hooks.ts';

type DialogName = null | 'channels' | 'dm' | 'invite';

function wsUrl(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
}

function makeStorage(userId: string) {
  try {
    if (typeof indexedDB !== 'undefined') return new IdbStorage(userId);
  } catch {
    /* fall through */
  }
  return new MemoryStorage();
}

export function Shell(props: {
  session: StoredSession;
  route: Route;
  onSignOut: (notice?: string) => void;
}) {
  const { session } = props;
  const settings = useMemo(() => loadSettings(), []);
  const engine = useMemo(
    () =>
      new ChatEngine({
        url: wsUrl(),
        token: session.token,
        me: session.user,
        storage: makeStorage(session.user.id),
        socketFactory: browserSocket,
        dataSaver: settings.dataSaver,
        initialProfile: settings.profile,
        onAuthError: () => props.onSignOut('Your session ended. Please sign in again.'),
      }),
    [session.token],
  );
  const [loaded, setLoaded] = useState(false);
  const snap = useSnapshot(engine);
  const wide = useMedia('(min-width: 900px)');
  const [dialog, setDialog] = useState<DialogName>(null);
  const [networkOpen, setNetworkOpen] = useState(false);
  const [announce, setAnnounce] = useState('');
  const drafts = useRef(new Map<string, string>());
  const [, bump] = useState(0);
  const pendingOpen = useRef<string | null>(null);
  const lastRoom = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    void engine.init().then(() => {
      if (!alive) return;
      setLoaded(true);
      engine.start();
    });
    const nudge = () => engine.nudge();
    addEventListener('online', nudge);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') nudge();
    });
    return () => {
      alive = false;
      removeEventListener('online', nudge);
      engine.stop();
    };
  }, [engine]);

  const activeId = props.route.name === 'room' ? props.route.id : null;
  const room = snap.rooms.find((r) => r.id === activeId) ?? null;

  // A room the user asked for over REST appears through the WebSocket a moment later.
  useEffect(() => {
    const want = pendingOpen.current;
    if (want && snap.rooms.some((r) => r.id === want)) {
      pendingOpen.current = null;
      setDialog(null);
      go(`#/r/${want}`);
    }
  }, [snap.version]);

  // Keep the tab title useful, and announce connection changes to screen readers.
  const totalUnread = snap.rooms.reduce((n, r) => n + r.unread, 0);
  useEffect(() => {
    document.title = totalUnread > 0 ? `(${totalUnread}) Kikao` : 'Kikao';
  }, [totalUnread]);
  const prevLink = useRef(snap.link);
  useEffect(() => {
    if (prevLink.current !== snap.link) {
      if (snap.link === 'online') setAnnounce('Back online.');
      else if (snap.link === 'offline')
        setAnnounce("You're offline. Messages will send when you reconnect.");
      prevLink.current = snap.link;
    }
  }, [snap.link]);

  // Returning to the list: put focus back where the person was.
  useEffect(() => {
    if (activeId) {
      lastRoom.current = activeId;
    } else if (lastRoom.current && !wide) {
      document.querySelector<HTMLElement>(`[data-room-id="${lastRoom.current}"]`)?.focus();
    }
  }, [activeId, wide]);

  const setProfile = (p: LinkProfile) => {
    engine.setProfile(p);
    saveSettings({ ...loadSettings(), profile: p });
  };
  const setSaver = (on: boolean) => {
    engine.setDataSaver(on);
    saveSettings({ ...loadSettings(), dataSaver: on });
  };
  const openWhenReady = (id: string) => {
    if (snap.rooms.some((r) => r.id === id)) {
      setDialog(null);
      go(`#/r/${id}`);
    } else {
      pendingOpen.current = id;
    }
  };

  const showList = wide || !activeId;
  const showChat = wide || !!activeId;

  return (
    <div class="app" data-view={activeId ? 'chat' : 'list'}>
      {showList && (
        <Sidebar
          snap={snap}
          loaded={loaded}
          activeId={activeId}
          networkOpen={networkOpen}
          onNetwork={() => setNetworkOpen((o) => !o)}
          onNewChannel={() => setDialog('channels')}
          onNewDm={() => setDialog('dm')}
          onInvite={() => setDialog('invite')}
          onSignOut={() => props.onSignOut()}
          onSaver={setSaver}
        />
      )}
      {showChat && (
        <main class="pane" id="main">
          {room ? (
            <ChatView
              key={room.id}
              engine={engine}
              snap={snap}
              room={room}
              draft={drafts.current.get(room.id) ?? ''}
              onDraft={(v) => {
                drafts.current.set(room.id, v);
                bump((n) => n + 1);
              }}
              onBack={() => go('#/')}
              onOpenNetwork={() => setNetworkOpen((o) => !o)}
              networkOpen={networkOpen}
              wide={wide}
            />
          ) : (
            <div class="welcome">
              <Logo size={56} />
              <h2>
                {activeId && loaded ? 'That conversation is not available' : 'Pick a conversation'}
              </h2>
              <p class="muted">
                {snap.rooms.length === 0 && loaded
                  ? 'Join a channel or start a direct message to begin.'
                  : 'Everything you write is saved on this device first, so it is safe even if the connection is not.'}
              </p>
            </div>
          )}
        </main>
      )}

      <NetworkPanel
        open={networkOpen}
        snap={snap}
        onClose={() => setNetworkOpen(false)}
        onProfile={setProfile}
        onSaver={setSaver}
      />
      {dialog === 'channels' && (
        <ChannelsDialog
          token={session.token}
          snap={snap}
          onClose={() => setDialog(null)}
          onOpenRoom={openWhenReady}
        />
      )}
      {dialog === 'dm' && (
        <DmDialog
          token={session.token}
          snap={snap}
          onClose={() => setDialog(null)}
          onOpenRoom={openWhenReady}
        />
      )}
      {dialog === 'invite' && (
        <InviteDialog token={session.token} onClose={() => setDialog(null)} />
      )}
      <p class="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
