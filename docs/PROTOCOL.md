# Kikao wire protocol (v1)

This is the contract between `packages/client/src/engine` and `packages/server/src`. The types live in
[`packages/protocol/src/frames.ts`](../packages/protocol/src/frames.ts); this page explains the behaviour
behind them.

The protocol is JSON text frames over one WebSocket at `/ws`. A few REST calls (sign-in, create a channel,
open a DM) sit beside it. Everything the protocol promises comes from four ideas:

1. **The server is the only source of order.** Each room has a log. The server stamps every stored message
   with the next integer `seq` (1, 2, 3, ...). Clients never invent order.
2. **A message has an identity before it has a number.** The client makes an idempotency `key` (a ULID)
   when the user presses send. The pair (author, key) is stored once, however many times it is sent.
3. **Clients pull what they missed.** Every device remembers `last_seq` per room. After any disconnect it
   says "I have up to N" and the server replays the rest.
4. **Receipts are cursors, not events.** "Delivered" and "read" are two monotonic numbers per member per
   room, not one frame per message.

## Frames

Client to server:

| `t`       | Fields                                         | Purpose                                                                |
| --------- | ---------------------------------------------- | ---------------------------------------------------------------------- |
| `hello`   | `v`, `token`, `rooms{room:last_seq}`, `saver?` | First frame. Authenticates and asks for the gap in every room.         |
| `send`    | `room`, `key`, `body`, `prev?`                 | Post a message. `prev` is my previous unacknowledged key in this room. |
| `sync`    | `rooms{room:last_seq}`                         | Ask for a replay of specific rooms (gap detected, or next page).       |
| `history` | `room`, `before`, `limit?`                     | "Load earlier": messages older than `before`.                          |
| `recv`    | `room`, `upTo`                                 | This user's devices have received everything up to `upTo`.             |
| `read`    | `room`, `upTo`                                 | This user has read up to `upTo` (implies `recv`).                      |
| `typing`  | `room`, `on`                                   | Ephemeral. Never stored.                                               |
| `prefs`   | `saver`                                        | Switch data-saver mode on this connection.                             |
| `ping`    | `n`                                            | App-level heartbeat (browsers cannot see WebSocket ping frames).       |

Server to client:

| `t`        | Fields                                     | Purpose                                                                          |
| ---------- | ------------------------------------------ | -------------------------------------------------------------------------------- |
| `welcome`  | `me`, `rooms[]`, `online?`, `limits`       | Handshake done. Room list with each room's head, members and everyone's cursors. |
| `msgs`     | `room`, `base`, `msgs[]`, `more`, `reset?` | A replay page. `base` is the seq just before the first message.                  |
| `msg`      | `room`, `m{seq,key,from,body,ts}`          | A live message from someone else (or from my other device).                      |
| `ack`      | `room`, `key`, `seq`, `ts`, `dup?`         | "Stored". Sent only to the connection that sent it.                              |
| `nack`     | `room`, `key`, `code`, `retryMs?`          | Refused. See below for which codes are retryable.                                |
| `history`  | `room`, `msgs[]`, `more`                   | Answer to `history`.                                                             |
| `receipt`  | `room`, `u`, `d`, `r`                      | User `u` has now received up to `d` and read up to `r`.                          |
| `typing`   | `room`, `u`, `on`                          | Someone started or stopped typing.                                               |
| `presence` | `u`, `on`                                  | Someone came online or went offline.                                             |
| `room`     | `room`                                     | A room was created, joined, or a DM opened. Full `RoomInfo`.                     |
| `pong`     | `n`, `heads{room:head}`                    | Heartbeat reply, with every room's head seq.                                     |
| `error`    | `code`, `message`                          | Protocol violation or auth failure; usually followed by a close.                 |

## Sending a message exactly once

"Exactly once" is built from **at-least-once delivery plus an idempotent receiver**. The client retries
until it hears `ack`; the server makes retries harmless.

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant C as Client (outbox in IndexedDB)
  participant S as Server (SQLite)
  participant B as Other member

  U->>C: press send
  C->>C: key = ULID(); write {key, room, body} to outbox
  C-->>U: show bubble, status "sending"
  C->>S: send {room, key, body, prev}
  S->>S: BEGIN; (author,key) seen? no; seq = head+1; INSERT; COMMIT
  S->>C: ack {key, seq}
  S->>B: msg {seq, key, from, body}
  C->>C: apply to room log, delete from outbox
  C-->>U: status "sent"
  Note over C,S: If the ack is lost, the client resends the same key.<br/>S finds (author,key), skips the insert, and answers ack {seq, dup:true}.
```

The server's ordering rule is one transaction: look the key up, bump `rooms.head`, insert. SQLite serialises
writers, so two devices cannot be given the same `seq`.

### Retries and the ordering guard

A client may have several messages in flight. If the first is lost and the second arrives, the server would
store them in the wrong order. So each `send` carries `prev`, the key of my previous message in that room
that is still unacknowledged. If the server has not stored `prev`, it answers `nack gap` (retry in 150 ms)
and stores nothing. The client then resends the missing predecessor immediately.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: send A1 (lost in transit)
  C->>S: send A2 {prev: A1}
  S->>C: nack {key: A2, code: gap, retryMs: 150}
  Note over C: gap nack: resend A1 now, A2 after 150 ms
  C->>S: send A1
  S->>C: ack {A1, seq 7}
  C->>S: send A2 {prev: A1}
  S->>C: ack {A2, seq 8}
```

`nack` codes:

| Code           | Meaning                                        | Client behaviour                                |
| -------------- | ---------------------------------------------- | ----------------------------------------------- |
| `rate_limited` | Token bucket empty. `retryMs` says when.       | Wait, resend, do not count as a failed attempt. |
| `gap`          | The message before this one has not arrived.   | Resend the predecessor now, this one later.     |
| `too_large`    | Body over `limits.maxBodyChars` (2000).        | Final. Show "Not sent", offer Remove.           |
| `invalid`      | Empty or contains control characters.          | Final.                                          |
| `forbidden`    | Not a member of the room.                      | Final.                                          |
| `key_reuse`    | The key was already used for a different room. | Final.                                          |

Only a message that would really be stored costs a rate-limit token. Retries of stored messages and `gap`
refusals are free, otherwise a lossy link would spend its own allowance on resends and starve itself.

## Reconnect and replay

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  Note over C: link drops. Outbox keeps every unacked message.
  C->>C: wait backoff(attempt) = jitter(min(30s, 500ms * 2^attempt))
  C->>S: hello {token, rooms: {general: 41, ops: 7}}
  S->>C: welcome {rooms[], online[], limits}
  S->>C: msgs {room: general, base: 41, msgs: [42..141], more: true}
  C->>S: sync {rooms: {general: 141}}
  S->>C: msgs {room: general, base: 141, msgs: [142..150], more: false}
  C->>S: send ... (every unacked outbox entry, in order, same keys)
```

- Replay is **pull-based**: the server sends one page (100 messages) and waits for the next `sync`. That is
  the protocol's backpressure on the replay path.
- If a device is more than 500 messages behind (or brand new on a busy room), the server sends only the
  latest 50 with `reset: true` and `base = head - 50`. The client drops its cached log for that room and
  starts from `base`. Older messages come on demand through `history`.
- The attempt counter resets only after `welcome`, not after the TCP connect. A server that accepts and then
  drops the connection is still backed off.

## Out-of-order and lost frames

The client's room log is contiguous by construction. A live `msg` with `seq <= last_seq` is a duplicate and
is ignored. One with `seq > last_seq + 1` is parked and a `sync` is sent for the hole. Frames that vanish
without a trace are caught by the heartbeat: every `pong` carries each room's head, so a client that is behind
asks again.

```mermaid
sequenceDiagram
  participant C as Client (last_seq = 10)
  participant S as Server
  S->>C: msg seq 11
  S--xC: msg seq 12 (lost)
  S->>C: msg seq 13
  Note over C: 13 > 11 + 1: park it, ask for the hole
  C->>S: sync {room: 10 -> 11}
  S->>C: msgs {base: 11, msgs: [12, 13]}
  Note over C: log is 11, 12, 13 again. A late duplicate of 13 is dropped.
```

## Delivery states

| State       | Meaning                                             | Source                                |
| ----------- | --------------------------------------------------- | ------------------------------------- |
| `sending`   | In my outbox, not acknowledged.                     | local                                 |
| `sent`      | The server stored it and gave it a `seq`.           | `ack`                                 |
| `delivered` | At least one other member's device has received it. | another member's `recv` cursor >= seq |
| `read`      | At least one other member has read it.              | another member's `read` cursor >= seq |

A device reports `recv` after it has applied messages (coalesced over 400 ms), and `read` while the room is on
screen and scrolled to the newest message. The server clamps cursors to the room head and never moves them
backward. A member who joins later starts with both cursors at 0 and is not reported as having received
messages that were sent before they arrived.

**Fan-out is targeted.** When Ana's cursor moves from 40 to 55, the server asks who wrote messages 41-55 and
sends the `receipt` only to them, plus Ana's other devices (so unread badges agree). In a 30-person channel
a read cursor costs two or three frames, not 29. Cost is O(authors in range), and the design assumes small
teams.

## Heartbeat and half-open connections

- The **client** sends `ping` every 15 s (45 s in data saver). If nothing at all arrives within 6 s, it
  probes once more; after two misses it abandons the socket and reconnects. Any inbound frame counts as proof
  of life, so a busy link never trips this.
- The **server** sends WebSocket-level pings every 20 s and terminates any socket that did not answer the
  previous one.

## Limits, rate limiting, backpressure

| Limit                 | Value                                                   | On violation                       |
| --------------------- | ------------------------------------------------------- | ---------------------------------- |
| Frame size            | 16 KiB                                                  | Socket closed, code 1009           |
| Message body          | 2000 characters                                         | `nack too_large`                   |
| Sends                 | burst 20, 5 per second per user (shared by all devices) | `nack rate_limited` with `retryMs` |
| Frames per connection | burst 100, 100 per second                               | Socket closed, code 4429           |
| Typing frames         | burst 5, 2 per second                                   | Dropped silently                   |
| Devices per user      | 10                                                      | Extra connections refused          |
| Sign-in attempts      | 10 burst, 1 per 6 s per IP                              | HTTP 429                           |

**Backpressure** has two rules:

1. Ephemeral frames (typing, presence) are dropped when a socket has more than 64 KiB queued.
2. A durable frame is never dropped silently. If a socket has more than 1 MiB queued, the server closes it
   with code 4408. The client reconnects and replays from `last_seq`, so nothing is lost; the slow consumer
   just pays for its own slowness.

## Data-saver mode

`saver: true` (in `hello` or `prefs`) tells the server to send this connection no `typing` or `presence`
frames and to omit `online` from `welcome`. The client also stops sending `typing` and stretches its heartbeat
to 45 s. Messages, acks and receipts are unchanged.

## Close codes

| Code | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 1008 | Policy: bad or missing `hello`, too many connections             |
| 1009 | Frame too big                                                    |
| 4401 | Token rejected. The client clears its session and shows sign-in. |
| 4408 | Slow consumer. Reconnect and replay.                             |
| 4429 | Too many frames per second                                       |

## Authentication, deliberately minimal

`POST /api/session {name, invite}` returns `v1.<payload>.<hmac>`, an HMAC-SHA256 signed token holding the user
id, name and a 30-day expiry. The token goes in the first WebSocket frame (not the URL, so it never lands in an
access log). The "identity" is a display name; the same name always maps to the same user, so a second device
can sign in as the same person. See [the case study](CASE-STUDY.md#honest-scope-limits) for what production
authentication would add.
