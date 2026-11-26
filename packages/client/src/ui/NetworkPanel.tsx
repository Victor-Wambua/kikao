import { useEffect, useRef } from 'preact/hooks';
import type { LinkProfile, Snapshot } from '../engine/index.ts';
import { Close } from './icons.tsx';
import { kb } from './format.ts';

const OPTIONS: { id: LinkProfile; label: string; hint: string }[] = [
  { id: 'normal', label: 'Normal', hint: 'Your real connection.' },
  {
    id: 'offline',
    label: 'Offline',
    hint: 'Every connection fails. Messages queue on this device.',
  },
  {
    id: '2g',
    label: '2G-like',
    hint: 'About 800 ms round trip and 10% of frames lost in each direction.',
  },
  { id: 'flaky', label: 'Flaky', hint: 'Fast, but the link drops at random every few seconds.' },
];

export function NetworkPanel(props: {
  open: boolean;
  snap: Snapshot;
  onClose: () => void;
  onProfile: (p: LinkProfile) => void;
  onSaver: (on: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { snap } = props;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) d.show();
    if (!props.open && d.open) d.close();
  }, [props.open]);

  const s = snap.stats;
  return (
    <dialog
      ref={ref}
      class="sheet"
      aria-labelledby="net-title"
      onClose={props.onClose}
      onKeyDown={(e) => {
        if (e.key === 'Escape') props.onClose();
      }}
      data-testid="net-panel"
    >
      <header class="modal-head">
        <h2 id="net-title">Network lab</h2>
        <button
          type="button"
          class="icon-btn"
          aria-label="Close network lab"
          onClick={props.onClose}
        >
          <Close />
        </button>
      </header>
      <p class="muted small">
        Degrade this browser's connection and watch Kikao cope. Nothing leaves your machine
        differently; only this tab is affected.
      </p>
      <fieldset class="radio-group">
        <legend>Simulate</legend>
        {OPTIONS.map((o) => (
          <label key={o.id} class="radio">
            <input
              type="radio"
              name="profile"
              value={o.id}
              checked={snap.profile === o.id}
              onChange={() => props.onProfile(o.id)}
              data-testid={`profile-${o.id}`}
            />
            <span>
              <span class="radio-label">{o.label}</span>
              <span class="radio-hint">{o.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <label class="switch">
        <input
          type="checkbox"
          role="switch"
          checked={snap.dataSaver}
          onChange={(e) => props.onSaver(e.currentTarget.checked)}
          data-testid="data-saver"
        />
        <span>
          <span class="radio-label">Data saver</span>
          <span class="radio-hint">
            Stops typing and presence traffic and slows the heartbeat. Messages and receipts still
            flow.
          </span>
        </span>
      </label>

      <dl class="stats" aria-label="Live connection statistics">
        <div>
          <dt>Unsent</dt>
          <dd data-testid="stat-unsent">{snap.unsent}</dd>
        </div>
        <div>
          <dt>Round trip</dt>
          <dd>{s.rttMs === null ? '–' : `${s.rttMs} ms`}</dd>
        </div>
        <div>
          <dt>Reconnects</dt>
          <dd>{s.reconnects}</dd>
        </div>
        <div>
          <dt>Resends</dt>
          <dd>{s.resends}</dd>
        </div>
        <div>
          <dt>Frames lost</dt>
          <dd>{s.simDropped}</dd>
        </div>
        <div>
          <dt>Sent</dt>
          <dd>{kb(s.bytesOut)}</dd>
        </div>
        <div>
          <dt>Received</dt>
          <dd>{kb(s.bytesIn)}</dd>
        </div>
      </dl>
    </dialog>
  );
}
