/** Hard limits shared by server and client. The server sends them in `welcome`. */
export const LIMITS = {
  /** Message body, in UTF-16 code units. */
  maxBodyChars: 2000,
  /** Largest accepted WebSocket frame, in bytes. Anything bigger closes the socket. */
  maxFrameBytes: 16 * 1024,
  maxNameChars: 32,
  maxRoomNameChars: 40,
  /** `send` token bucket: burst size and sustained refill per second, per user. */
  sendBurst: 20,
  sendPerSec: 5,
  /** Replay: pages of this many messages, pulled by the client. */
  replayPage: 100,
  /** If a device is further behind than this, the server sends the tail instead. */
  replayMax: 500,
  /** Size of the tail sent to a device that is too far behind (or brand new on a busy room). */
  historyTail: 50,
  /** Page size for "load earlier". */
  historyPage: 50,
} as const;

export type Limits = typeof LIMITS;

export const PROTOCOL_VERSION = 1;

/** WebSocket close codes used by Kikao. */
export const CLOSE = {
  normal: 1000,
  policy: 1008,
  tooBig: 1009,
  /** The client should re-authenticate (token rejected). */
  unauthorized: 4401,
  /** The server dropped a slow consumer. Reconnect and replay. */
  slowConsumer: 4408,
  /** Too many frames per second. */
  tooFast: 4429,
} as const;
