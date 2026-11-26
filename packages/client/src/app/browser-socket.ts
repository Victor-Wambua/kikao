import type { SocketFactory, SocketLike } from '../engine/types.ts';

/** Adapt the browser WebSocket to the engine's SocketLike. */
export const browserSocket: SocketFactory = (url) => {
  const ws = new WebSocket(url);
  const s: SocketLike = {
    send: (d) => ws.send(d),
    close: (code, reason) => {
      try {
        ws.close(code, reason);
      } catch {
        /* never opened */
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
  };
  ws.onopen = () => s.onopen?.();
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') s.onmessage?.(ev.data);
  };
  ws.onclose = (ev) => s.onclose?.(ev.code, ev.reason);
  ws.onerror = () => undefined; // `close` always follows
  return s;
};
