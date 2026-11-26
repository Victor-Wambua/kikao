# Case study: Kikao, chat for connections that do not behave

## The problem

Most chat software is designed on stable broadband. On a patchy mobile network, or when data is metered,
the failures are the same everywhere I have seen them: a message sits on "sending" and then disappears; a
retry posts it twice; two people see the same conversation in a different order; and the UI shows a tick
that the app cannot actually justify.

People cope by sending again (which creates the duplicates), by switching to SMS, or by phoning to ask
"did you get my message?". In my own work a lost or doubled record costs money or trust, so I wanted to see
how far careful protocol design can go before any fancy infrastructure is needed.

## Goals and non-goals

**Goals.** A message typed once is stored once, in one agreed order, and every device converges on the same
view. The UI only claims what is true. The app opens and accepts input with no network. It is light on data.

**Non-goals.** End-to-end encryption, push notifications when the PWA is closed, attachments, voice, search,
federation, horizontal scaling. I list what this costs in [Honest scope limits](#honest-scope-limits).

## What I built

A Node server (plain `node:http`, `ws`, built-in `node:sqlite`) and an installable Preact PWA, in one
TypeScript monorepo with a shared `protocol` package. The client is split in two: a framework-free
**engine** (connection, outbox, ordered room log, receipts) and a thin UI. The engine takes its socket,
storage and clock as parameters, which is why the same code runs in the browser, in unit tests under fake
timers, and in integration tests against a real server.

![Kikao on a phone with no connection](screenshots/phone-offline.png)

The headline feature for demos is the **network lab** built into the UI: Offline, a 2G-like link (about
800 ms round trip, 10% frame loss in each direction), and a flaky link that drops at random. It wraps the
socket factory, so the engine cannot tell it from a real bad network. It is also what the tests use.

## Design decisions and trade-offs

**1. Exactly-once is at-least-once plus idempotency.** A network cannot tell a sender whether a lost
message or a lost acknowledgement was the problem, so "exactly once" over a wire is not on offer. What is
on offer: the client retries until it hears an ack, and the server stores each (author, idempotency key)
once. The key is a ULID made when the user presses send, before any network is involved. I considered
asking the server for an id first; that needs a round trip, which is the one thing I cannot assume. I
considered content hashes; two honest identical messages ("ok", "ok") would collapse.

**2. The server assigns sequence numbers, per room.** Client clocks drift and timestamps tie. A server-side
integer, assigned inside the same SQLite transaction that does the insert, gives a total order that every
device can reproduce, and it makes gap detection trivial: if I have 41 and I receive 43, I am missing 42.
Alternatives were client-side Lamport or vector clocks (correct, but every client carries ordering
metadata and merges), and CRDTs (overkill for an append-only log with one writer of order). The price is
that the server is a single point of ordering. For a team chat that is the right trade.

**3. The outbox is the source of truth for anything unacknowledged.** The message is written to IndexedDB
before the UI shows it. It leaves the outbox only on an ack, or when a replay carries the same key back
(which heals a lost ack). Local pending messages are shown after confirmed ones, in their own style,
instead of being slotted into the timeline by a guessed timestamp, because their real position does not
exist yet. A hard part: the outbox entry is deleted on ack but the message may not be applicable to the log
yet (a message from someone else with a lower seq is still on its way). The engine keeps an in-memory
"acked, not yet applied" state so the bubble never disappears in between.

**4. A predecessor guard instead of stop-and-wait.** If a user sends A1 then A2 and A1 is lost, a naive
server stores A2 first and the author's own messages arrive inverted. Stop-and-wait fixes it but makes a
2G link crawl. Each `send` instead carries `prev`, the key of my previous unacknowledged message; the
server refuses (`nack gap`) if it has not stored it. That bug shaped the rate limiter too. My first
version charged a token for every `send` frame, so on a lossy link the resends drained the allowance and
the link starved itself: a 60-message chaos test took 30 seconds. Charging only for messages that are
really stored, and resending the stuck predecessor the moment a gap nack arrives, took it to about 7.

**5. Receipts are cursors.** A tick per message per reader would be thousands of frames in a busy channel.
Instead every member has two monotonic numbers per room, `delivered` and `read`, and the server tells only
the authors whose messages a cursor newly covers. Reading a 30-person channel costs about as many frames as
there are people who wrote the unread messages, not 29. Cursors only move forward and are clamped to the
room head, so a stale or reordered update cannot make a message "unread". The trade-off is resolution: the
sender sees that _someone_ read it, not a per-person timeline, and the design suits small teams.

**6. Backpressure by disconnecting.** Typing and presence are dropped when a socket is backed up. Durable
frames are never dropped silently; a consumer more than 1 MiB behind is closed, and it recovers by
replaying from its `last_seq`. Replay itself is pull-based, one page per request, so a device coming back
after a day cannot flood itself.

## How it is kept correct and safe

- **Tests: 158 unit and integration tests, plus 3 browser end-to-end tests, all passing in CI on Node 22
  and 24.** Unit tests cover idempotency and ordering in the database, the room log, the outbox schedule, the
  reconnect backoff under fake timers, and the hub's rate limit and backpressure with fake sockets.
- **Integration tests use real WebSockets against a real server:** offline send then reconnect delivers
  exactly once; one key sent repeatedly across connections stores once; a server restart with messages
  queued on both sides converges with no loss or duplicates; shuffled frames with 15% loss still give
  identical, correctly ordered logs (the test asserts frames were really dropped); two devices of one
  person; receipts; replay and history; a silent half-open socket is terminated.
- **The Playwright tests** run two browser contexts. One goes offline from the network lab, writes, reloads,
  and comes back; the other asserts each message appears exactly once. A third reloads with the
  browser offline and checks that the app opens from the cached shell and local cache.
- **Input** is validated at every boundary (`parseClientFrame` never trusts shape), SQL is parameterised,
  messages are rendered as text nodes with a small safe auto-linker (http/https only, no credentials in the
  URL, punycode hosts shown as the real host), and the server sends a strict CSP with no inline script.
- **Session tokens** are HMAC-SHA256 and compared in constant time. Invite codes are compared in constant
  time too.

## What I'd do differently, and what's next

- The server holds one SQLite file. Per-room sequence assignment relies on a single writer; a multi-node
  deployment needs a per-room leader or a database with row-level sequences.
- A Background Sync registration could flush the outbox when the tab is closed. Browsers support this
  unevenly, so I left it out rather than half-implement it.
- Measure on a real 2G link. The simulator is a model, not a phone.

Some numbers, all from this repository: the app shell is 24 KB gzipped JavaScript and 4 KB CSS; an
application-level heartbeat round trip is 77 bytes; in one measured two-person run, writing a 40-character
message and having it delivered and read cost the sender 226 bytes up and 419 down including a few
accelerated test heartbeats. I did not benchmark throughput.

## Honest scope limits

- **No end-to-end encryption.** The server reads every message. TLS is expected in front of it.
- **No push notifications on a closed PWA.** The app can only receive while it is open. Real push needs a
  push service, VAPID keys and a notification payload design that does not leak content; I did not build it.
- **Text only.** Image attachments are deliberately skipped: they change the data-cost story and need
  storage, scanning and resumable uploads.
- **Authentication is deliberately minimal.** A display name plus a shared workspace invite code, and a
  signed token. Anyone with the invite can claim any unclaimed name, and any existing name, which means they
  become that person. A production system would add passkeys or one-time email codes per person,
  per-device sessions with revocation, short-lived tokens with refresh, an owner/admin role, invite
  expiry and rotation, and an audit trail.
- **One tab per browser profile** is the tested case. Two tabs share one outbox; idempotency keys keep that
  safe, but I did not add a cross-tab leader election.
- **Small teams.** The receipt fan-out and the in-memory presence map assume tens of people per room.

## Status

Portfolio build, runs locally with synthetic sample data. Nothing is deployed. Everything in the
screenshots was produced by driving the real app with two browser contexts; names and messages are made up.
There are no third-party network calls at build, test or run time.
