import { useEffect, useState } from 'preact/hooks';
import type { UserRef } from '@kikao/protocol';
import type { LinkProfile } from '../engine/types.ts';

const SESSION_KEY = 'kikao.session';
const SETTINGS_KEY = 'kikao.settings';

export interface StoredSession {
  token: string;
  user: UserRef;
}

export interface Settings {
  dataSaver: boolean;
  profile: LinkProfile;
}

/** localStorage can throw (private mode, blocked storage); the app must still work without it. */
function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: fall back to in-memory state for this tab */
  }
}

export const loadSession = (): StoredSession | null => {
  const s = read<StoredSession>(SESSION_KEY);
  return s && typeof s.token === 'string' && s.user?.id ? s : null;
};
export const saveSession = (s: StoredSession | null): void => write(SESSION_KEY, s);

const PROFILES: LinkProfile[] = ['normal', 'offline', '2g', 'flaky'];
export function loadSettings(): Settings {
  const s = read<Partial<Settings>>(SETTINGS_KEY);
  return {
    dataSaver: s?.dataSaver === true,
    profile: PROFILES.includes(s?.profile as LinkProfile) ? (s?.profile as LinkProfile) : 'normal',
  };
}
export const saveSettings = (s: Settings): void => write(SETTINGS_KEY, s);

export type Route =
  { name: 'list' } | { name: 'room'; id: string } | { name: 'join'; code: string };

export function parseRoute(hash: string): Route {
  const join = /^#\/join\/([A-Za-z0-9-]{1,40})$/.exec(hash);
  if (join) return { name: 'join', code: (join[1] as string).toUpperCase() };
  const room = /^#\/r\/([A-Za-z0-9_-]{1,40})$/.exec(hash);
  if (room) return { name: 'room', id: room[1] as string };
  return { name: 'list' };
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}

export const go = (hash: string): void => {
  location.hash = hash;
};
