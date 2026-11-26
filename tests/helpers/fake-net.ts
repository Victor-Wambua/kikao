import type { ClientFrame, Message, RoomInfo, ServerFrame, UserRef } from '@kikao/protocol';
import { LIMITS } from '@kikao/protocol';
import type { SocketFactory, SocketLike } from '@kikao/client';

/** A scriptable socket: the test plays the server. */
export class FakeSock implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((data: string) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;
  sent: ClientFrame[] = [];
  closed = false;
  isOpen = false;

  send(data: string): void {
    if (!this.isOpen) throw new Error('socket not open');
    this.sent.push(JSON.parse(data) as ClientFrame);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.isOpen = true;
    this.onopen?.();
  }
  push(frame: ServerFrame): void {
    this.onmessage?.(JSON.stringify(frame));
  }
  serverClose(code = 1006): void {
    this.isOpen = false;
    this.onclose?.(code, '');
  }
  of<T extends ClientFrame['t']>(t: T): Extract<ClientFrame, { t: T }>[] {
    return this.sent.filter((f): f is Extract<ClientFrame, { t: T }> => f.t === t);
  }
}

export class FakeNet {
  sockets: FakeSock[] = [];
  factory: SocketFactory = () => {
    const s = new FakeSock();
    this.sockets.push(s);
    return s;
  };
  get last(): FakeSock {
    const s = this.sockets[this.sockets.length - 1];
    if (!s) throw new Error('no socket yet');
    return s;
  }
}

export const ME: UserRef = { id: 'u-me', name: 'Me' };
export const BOB: UserRef = { id: 'u-bob', name: 'Bob' };

export function roomInfo(over: Partial<RoomInfo> = {}): RoomInfo {
  return {
    id: 'r1',
    kind: 'channel',
    name: 'general',
    head: 0,
    members: [ME, BOB],
    delivered: 0,
    read: 0,
    peers: [{ u: BOB.id, d: 0, r: 0 }],
    ...over,
  };
}

export function welcome(rooms: RoomInfo[] = [roomInfo()], online: string[] = []): ServerFrame {
  return { t: 'welcome', v: 1, me: ME, rooms, online, limits: LIMITS, now: Date.now() };
}

export function msg(seq: number, from: UserRef, body: string, key?: string): Message {
  return {
    seq,
    key: key ?? `K${String(seq).padStart(25, '0')}`,
    from: from.id,
    body,
    ts: 1_000 + seq,
  };
}
