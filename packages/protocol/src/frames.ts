import type { Limits } from './limits.ts';

export interface UserRef {
  id: string;
  name: string;
}

export interface Message {
  /** Per-room, server-assigned, strictly increasing, starts at 1. */
  seq: number;
  /** Client-generated idempotency key (ULID). */
  key: string;
  /** Author user id. */
  from: string;
  body: string;
  /** Server time, ms since epoch. */
  ts: number;
}

export interface PeerCursor {
  /** user id */
  u: string;
  /** highest seq this user's devices have received */
  d: number;
  /** highest seq this user has read */
  r: number;
}

export interface RoomInfo {
  id: string;
  kind: 'channel' | 'dm';
  /** Channel name; null for DMs (the client names a DM after the other member). */
  name: string | null;
  /** Highest assigned seq. */
  head: number;
  members: UserRef[];
  /** My own cursors. */
  delivered: number;
  read: number;
  /** Everyone else's cursors. */
  peers: PeerCursor[];
}

/* ------------------------------ client -> server ------------------------------ */

export interface HelloFrame {
  t: 'hello';
  v: number;
  token: string;
  /** last_seq per room, as known by this device. */
  rooms: Record<string, number>;
  saver?: boolean;
}
export interface SendFrame {
  t: 'send';
  room: string;
  key: string;
  body: string;
  /** Key of my previous unacknowledged message in this room (ordering guard). */
  prev?: string;
}
export interface SyncFrame {
  t: 'sync';
  rooms: Record<string, number>;
}
export interface HistoryFrame {
  t: 'history';
  room: string;
  before: number;
  limit?: number;
}
export interface RecvFrame {
  t: 'recv';
  room: string;
  upTo: number;
}
export interface ReadFrame {
  t: 'read';
  room: string;
  upTo: number;
}
export interface TypingOutFrame {
  t: 'typing';
  room: string;
  on: boolean;
}
export interface PrefsFrame {
  t: 'prefs';
  saver: boolean;
}
export interface PingFrame {
  t: 'ping';
  n: number;
}

export type ClientFrame =
  | HelloFrame
  | SendFrame
  | SyncFrame
  | HistoryFrame
  | RecvFrame
  | ReadFrame
  | TypingOutFrame
  | PrefsFrame
  | PingFrame;

/* ------------------------------ server -> client ------------------------------ */

export interface WelcomeFrame {
  t: 'welcome';
  v: number;
  me: UserRef;
  rooms: RoomInfo[];
  /** Ids of members who are online. Omitted in data-saver mode. */
  online?: string[];
  limits: Limits;
  now: number;
}
export interface MsgsFrame {
  t: 'msgs';
  room: string;
  /** The seq immediately before the first message in this frame. */
  base: number;
  msgs: Message[];
  /** True when the client should ask again (pull-based paging). */
  more: boolean;
  /** True when the device was too far behind: drop the cached log and restart from `base`. */
  reset?: boolean;
}
export interface MsgFrame {
  t: 'msg';
  room: string;
  m: Message;
}
export interface AckFrame {
  t: 'ack';
  room: string;
  key: string;
  seq: number;
  ts: number;
  /** True if this key had been stored already (a retry). */
  dup?: boolean;
}
export type NackCode = 'rate_limited' | 'gap' | 'too_large' | 'invalid' | 'forbidden' | 'key_reuse';
export interface NackFrame {
  t: 'nack';
  room: string;
  key: string;
  code: NackCode;
  /** For retryable codes: when to try again. */
  retryMs?: number;
}
export interface HistoryResultFrame {
  t: 'history';
  room: string;
  msgs: Message[];
  more: boolean;
}
export interface ReceiptFrame {
  t: 'receipt';
  room: string;
  u: string;
  d: number;
  r: number;
}
export interface TypingInFrame {
  t: 'typing';
  room: string;
  u: string;
  on: boolean;
}
export interface PresenceFrame {
  t: 'presence';
  u: string;
  on: boolean;
}
export interface RoomFrame {
  t: 'room';
  room: RoomInfo;
}
export interface PongFrame {
  t: 'pong';
  n: number;
  /** Head seq of each of my rooms: lets a client notice a silently lost message. */
  heads: Record<string, number>;
}
export interface ErrorFrame {
  t: 'error';
  code: string;
  message: string;
}

export type ServerFrame =
  | WelcomeFrame
  | MsgsFrame
  | MsgFrame
  | AckFrame
  | NackFrame
  | HistoryResultFrame
  | ReceiptFrame
  | TypingInFrame
  | PresenceFrame
  | RoomFrame
  | PongFrame
  | ErrorFrame;
