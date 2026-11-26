import { render } from 'preact';
import { useState } from 'preact/hooks';
import { go, loadSession, saveSession, useRoute } from './app/state.ts';
import type { StoredSession } from './app/state.ts';
import { JoinScreen } from './ui/JoinScreen.tsx';
import { Shell } from './ui/Shell.tsx';

function App() {
  const [session, setSession] = useState<StoredSession | null>(() => loadSession());
  const [notice, setNotice] = useState('');
  const route = useRoute();

  if (!session) {
    return (
      <JoinScreen
        initialCode={route.name === 'join' ? route.code : ''}
        notice={notice}
        onSignedIn={(s) => {
          saveSession(s);
          setNotice('');
          setSession(s);
          go('#/');
        }}
      />
    );
  }
  return (
    <Shell
      key={session.user.id}
      session={session}
      route={route}
      onSignOut={(msg) => {
        saveSession(null);
        setNotice(msg ?? '');
        setSession(null);
        go('#/');
      }}
    />
  );
}

render(<App />, document.getElementById('root') as HTMLElement);

if ('serviceWorker' in navigator) {
  addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
