import { useEffect, useState } from 'preact/hooks';
import type { Lab } from './lab.ts';

/** Re-render when the lab changes, at most about ten times a second. */
export function useLabVersion(lab: Lab | null): number {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!lab) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = lab.subscribe(() => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        setN((n) => n + 1);
      }, 90);
    });
    // Countdowns ("retrying in 3 s") need a tick even when nothing else changes.
    const tick = setInterval(() => setN((n) => n + 1), 1000);
    return () => {
      off();
      clearInterval(tick);
      if (timer !== null) clearTimeout(timer);
    };
  }, [lab]);
  return lab?.version ?? 0;
}
