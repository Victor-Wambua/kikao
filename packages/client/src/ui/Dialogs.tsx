import { useEffect, useRef, useState } from 'preact/hooks';
import type { Snapshot } from '../engine/index.ts';
import { ApiError, api } from '../app/api.ts';
import { Modal } from './Modal.tsx';
import { Copy, Hash, Person } from './icons.tsx';

interface ChannelInfo {
  id: string;
  name: string;
  joined: boolean;
  members: number;
}

export function ChannelsDialog(props: {
  token: string;
  snap: Snapshot;
  onClose: () => void;
  onOpenRoom: (id: string) => void;
}) {
  const [channels, setChannels] = useState<ChannelInfo[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .channels(props.token)
      .then((r) => setChannels(r.channels))
      .catch((e: unknown) =>
        setError(e instanceof ApiError ? e.message : 'Could not load channels.'),
      );
  }, [props.token]);

  const run = async (fn: () => Promise<{ id: string }>) => {
    setBusy(true);
    setError('');
    try {
      const { id } = await fn();
      props.onOpenRoom(id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Channels" onClose={props.onClose}>
      <form
        class="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => api.createChannel(props.token, name));
        }}
      >
        <label class="field">
          <span class="field-label">Create a channel</span>
          <span class="field-row">
            <input
              class="input"
              value={name}
              onInput={(e) => setName(e.currentTarget.value)}
              placeholder="e.g. field-team"
              maxLength={40}
              autocomplete="off"
              data-testid="new-channel-name"
            />
            <button
              class="btn btn-primary"
              type="submit"
              disabled={busy || name.trim().length < 2}
              data-testid="create-channel"
            >
              Create
            </button>
          </span>
        </label>
      </form>
      {error && (
        <p class="field-error" role="alert">
          {error}
        </p>
      )}
      <h3 class="small-head">Browse</h3>
      {channels === null && !error ? (
        <p class="muted">Loading...</p>
      ) : (
        <ul class="pick-list">
          {(channels ?? []).map((c) => (
            <li key={c.id}>
              <span class="pick-main">
                <Hash width={18} height={18} />
                <span>
                  <span class="pick-name">{c.name}</span>
                  <span class="muted small">
                    {' '}
                    {c.members} {c.members === 1 ? 'member' : 'members'}
                  </span>
                </span>
              </span>
              {c.joined ? (
                <button type="button" class="btn btn-quiet" onClick={() => props.onOpenRoom(c.id)}>
                  Open
                </button>
              ) : (
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={() => void run(() => api.joinChannel(props.token, c.id))}
                >
                  Join
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

export function DmDialog(props: {
  token: string;
  snap: Snapshot;
  onClose: () => void;
  onOpenRoom: (id: string) => void;
}) {
  const [users, setUsers] = useState<{ id: string; name: string }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .users(props.token)
      .then((r) => setUsers(r.users.filter((u) => u.id !== props.snap.me.id)))
      .catch((e: unknown) =>
        setError(e instanceof ApiError ? e.message : 'Could not load people.'),
      );
  }, [props.token, props.snap.me.id]);

  const open = async (userId: string) => {
    setError('');
    try {
      const { id } = await api.openDm(props.token, userId);
      props.onOpenRoom(id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Something went wrong.');
    }
  };

  return (
    <Modal title="New message" onClose={props.onClose}>
      {error && (
        <p class="field-error" role="alert">
          {error}
        </p>
      )}
      {users === null && !error ? (
        <p class="muted">Loading...</p>
      ) : users && users.length === 0 ? (
        <div class="empty-side">
          <p class="muted">
            You are the only person here so far. Share the invite link to bring someone in.
          </p>
        </div>
      ) : (
        <ul class="pick-list">
          {(users ?? []).map((u) => (
            <li key={u.id}>
              <span class="pick-main">
                <Person width={18} height={18} />
                <span class="pick-name">{u.name}</span>
                {props.snap.online.has(u.id) && (
                  <span class="presence presence-inline" title="Online" />
                )}
              </span>
              <button
                type="button"
                class="btn"
                onClick={() => void open(u.id)}
                data-testid={`dm-${u.name}`}
              >
                Message
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

export function InviteDialog(props: { token: string; onClose: () => void }) {
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const linkRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .invite(props.token)
      .then((r) => setCode(r.invite))
      .catch((e: unknown) =>
        setError(e instanceof ApiError ? e.message : 'Could not load the invite.'),
      );
  }, [props.token]);

  const link = code ? `${location.origin}/#/join/${code}` : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      linkRef.current?.select();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Modal title="Invite people" onClose={props.onClose}>
      <p class="muted">
        Anyone with this link can join with a display name. There are no passwords in this demo, so
        share it only with people you trust.
      </p>
      {error && (
        <p class="field-error" role="alert">
          {error}
        </p>
      )}
      <label class="field">
        <span class="field-label">Invite link</span>
        <span class="field-row">
          <input
            ref={linkRef}
            class="input"
            readOnly
            value={link}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            class="btn btn-primary"
            onClick={() => void copy()}
            disabled={!code}
          >
            <Copy width={16} height={16} /> {copied ? 'Copied' : 'Copy'}
          </button>
        </span>
      </label>
      <p class="muted small">
        Invite code: <strong data-testid="invite-code">{code ?? '...'}</strong>
      </p>
      <p class="sr-only" role="status">
        {copied ? 'Invite link copied' : ''}
      </p>
    </Modal>
  );
}
