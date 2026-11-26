import type { Message, NackCode, RoomInfo } from '@kikao/protocol';

/** The slice of WebSocket the engine uses. Browser WebSocket and `ws` both fit via an adapter. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((data: string) => void) | null;
  onclose: ((code: number, reason: string) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Reads the globals at call time, so fake timers installed later are honoured. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface OutboxEntry {
  /** Idempotency key (ULID). */
  key: string;
  room: string;
  body: string;
  createdAt: number;
  /** `pending` retries until acknowledged; `failed` was refused for good and needs the user. */
  state: 'pending' | 'failed';
  failure?: NackCode;
}

export interface RoomRecord {
  id: string;
  info: RoomInfo;
  /** Highest contiguous seq applied to the local log. */
  lastSeq: number;
}

export interface Persisted {
  rooms: RoomRecord[];
  outbox: OutboxEntry[];
}

/** Durable storage for the offline cache and the outbox (IndexedDB in the browser). */
export interface Storage {
  load(): Promise<Persisted>;
  loadMessages(room: string, limit: number): Promise<Message[]>;
  /** Write the room record and messages atomically. `clear` first drops the cached messages. */
  commit(record: RoomRecord, msgs: Message[], clear?: boolean): Promise<void>;
  putOutbox(entry: OutboxEntry): Promise<void>;
  deleteOutbox(key: string): Promise<void>;
  /** Keep only the newest `keep` messages of a room. */
  trim(room: string, keep: number): Promise<void>;
}

export type LinkProfile = 'normal' | 'offline' | '2g' | 'flaky';

export type MessageStatus = 'sending' | 'failed' | 'sent' | 'delivered' | 'read';

export interface ChatItem {
  /** Idempotency key; stable for the life of the message. */
  key: string;
  seq: number | null;
  from: string;
  body: string;
  ts: number;
  mine: boolean;
  /** Only for my own messages. */
  status: MessageStatus | null;
  /** For my messages in channels: how many others have read it. */
  readBy: number;
  failure?: NackCode;
}

export interface Stats {
  bytesIn: number;
  bytesOut: number;
  framesIn: number;
  framesOut: number;
  reconnects: number;
  /** Frames the network simulator dropped on purpose. */
  simDropped: number;
  rttMs: number | null;
  resends: number;
}
