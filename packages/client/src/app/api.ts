import type { UserRef } from '@kikao/protocol';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const { token, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch {
    throw new ApiError(0, "You're offline. Try again when you're back online.");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export interface Session {
  token: string;
  user: UserRef;
}

export const api = {
  signIn: (name: string, invite: string) =>
    call<Session>('/api/session', { method: 'POST', body: JSON.stringify({ name, invite }) }),
  invite: (token: string) => call<{ invite: string }>('/api/invite', { token }),
  users: (token: string) => call<{ users: UserRef[] }>('/api/users', { token }),
  channels: (token: string) =>
    call<{ channels: { id: string; name: string; joined: boolean; members: number }[] }>(
      '/api/rooms',
      { token },
    ),
  createChannel: (token: string, name: string) =>
    call<{ id: string }>('/api/rooms', { method: 'POST', token, body: JSON.stringify({ name }) }),
  joinChannel: (token: string, id: string) =>
    call<{ id: string }>(`/api/rooms/${id}/join`, { method: 'POST', token }),
  openDm: (token: string, userId: string) =>
    call<{ id: string }>('/api/dm', { method: 'POST', token, body: JSON.stringify({ userId }) }),
};
