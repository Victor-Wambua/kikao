import { useState } from 'preact/hooks';
import { ApiError, api } from '../app/api.ts';
import type { StoredSession } from '../app/state.ts';
import { Logo } from './icons.tsx';

export function JoinScreen(props: {
  initialCode: string;
  notice: string;
  onSignedIn: (s: StoredSession) => void;
}) {
  const [name, setName] = useState('');
  const [code, setCode] = useState(props.initialCode);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const s = await api.signIn(name, code);
      props.onSignedIn({ token: s.token, user: s.user });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="join">
      <div class="join-card">
        <div class="join-brand">
          <Logo size={48} />
          <h1>Kikao</h1>
        </div>
        <p class="join-lede">
          Team chat that keeps working when your connection doesn't. Write offline, send once, lose
          nothing.
        </p>
        {props.notice && (
          <p class="banner" role="status">
            {props.notice}
          </p>
        )}
        <form class="stack" onSubmit={(e) => void submit(e)}>
          <label class="field">
            <span class="field-label">Your name</span>
            <input
              class="input"
              value={name}
              onInput={(e) => setName(e.currentTarget.value)}
              autocomplete="nickname"
              autoFocus
              maxLength={32}
              required
              placeholder="e.g. Wanjiru"
              data-testid="join-name"
            />
          </label>
          <label class="field">
            <span class="field-label">Invite code</span>
            <input
              class="input input-mono"
              value={code}
              onInput={(e) => setCode(e.currentTarget.value.toUpperCase())}
              autocomplete="off"
              autocapitalize="characters"
              spellcheck={false}
              required
              placeholder="ABCD-1234"
              data-testid="join-code"
            />
          </label>
          {error && (
            <p class="field-error" role="alert">
              {error}
            </p>
          )}
          <button
            class="btn btn-primary btn-wide"
            type="submit"
            disabled={busy}
            data-testid="join-submit"
          >
            {busy ? 'Joining...' : 'Join'}
          </button>
        </form>
        <ul class="join-points">
          <li>Messages are saved on your device before they are sent.</li>
          <li>A retry never makes a duplicate.</li>
          <li>Data saver mode stops the chatty extras.</li>
        </ul>
        <p class="muted small">
          No password: your name is your identity inside this workspace. That is deliberately
          minimal, see the README for what production auth would add.
        </p>
      </div>
    </main>
  );
}
