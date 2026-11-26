import { useEffect, useState } from 'preact/hooks';
import type { ChatEngine, Snapshot } from '../engine/index.ts';

/** Subscribe to the engine. The snapshot object changes identity on every engine update. */
export function useSnapshot(engine: ChatEngine): Snapshot {
  const [snap, setSnap] = useState<Snapshot>(() => engine.getSnapshot());
  useEffect(() => {
    setSnap(engine.getSnapshot());
    return engine.subscribe(() => setSnap(engine.getSnapshot()));
  }, [engine]);
  return snap;
}

/** Re-render every `ms` while `active`, for countdowns. */
export function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [active, ms]);
  return now;
}

export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}
