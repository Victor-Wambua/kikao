import type { Snapshot } from '../engine/index.ts';
import { useNow } from './hooks.ts';
import { Signal } from './icons.tsx';

const PROFILE_NAME = { normal: '', offline: 'simulated', '2g': '2G-like', flaky: 'flaky' } as const;

export function netLabel(
  snap: Snapshot,
  now: number,
): { text: string; tone: 'ok' | 'wait' | 'off' } {
  const sim = PROFILE_NAME[snap.profile];
  if (snap.link === 'online') {
    return { text: sim ? `Online · ${sim}` : 'Online', tone: 'ok' };
  }
  if (snap.link === 'connecting') return { text: 'Connecting…', tone: 'wait' };
  const secs = snap.retryAt ? Math.max(0, Math.ceil((snap.retryAt - now) / 1000)) : null;
  const base = snap.profile === 'offline' ? 'Offline · simulated' : 'Offline';
  return {
    text: secs !== null && snap.profile !== 'offline' ? `${base} · retry in ${secs}s` : base,
    tone: 'off',
  };
}

export function NetChip(props: { snap: Snapshot; onClick: () => void; expanded: boolean }) {
  const { snap } = props;
  const now = useNow(snap.link === 'offline' && snap.retryAt !== null);
  const { text, tone } = netLabel(snap, now);
  return (
    <button
      type="button"
      class={`chip chip-${tone}`}
      aria-haspopup="dialog"
      aria-expanded={props.expanded}
      aria-label={`Network: ${text}${snap.unsent ? `, ${snap.unsent} unsent` : ''}. Open network lab`}
      onClick={props.onClick}
      data-testid="net-chip"
    >
      <span class="chip-dot" aria-hidden="true" />
      <Signal width={16} height={16} />
      <span class="chip-text" data-testid="net-state">
        {text}
      </span>
      {snap.unsent > 0 && (
        <span class="chip-count" data-testid="unsent-count">
          {snap.unsent} unsent
        </span>
      )}
    </button>
  );
}
