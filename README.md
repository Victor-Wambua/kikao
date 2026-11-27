# Kikao

**Team chat built for unreliable connections.** Offline-first, never loses or duplicates a message, light on data.
_Kikao_ is Swahili for "a sitting, a gathering".

**Live demo: <https://victor-wambua.github.io/kikao/>**. Three simulated phones and a server running in your browser. Cut a link, drop a reply, write offline, and check that every message lands once.

[![CI](https://github.com/Victor-Wambua/kikao/actions/workflows/ci.yml/badge.svg)](https://github.com/Victor-Wambua/kikao/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22 | 24](https://img.shields.io/badge/node-22%20%7C%2024-3c873a)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6)

> **Status:** portfolio build. Runs locally with synthetic sample data. The server is not deployed; the live demo is a static page that runs the real code in your browser.

![Kikao on desktop: a channel, delivery ticks, and the sidebar](docs/screenshots/desktop-chat.png)

## Live demo

The [network lab](https://victor-wambua.github.io/kikao/) is a static page on GitHub Pages. It runs the project's real client engine (outbox, retries, reconnect, replay) and the real `Hub` and `Repo` server classes, unchanged, on SQLite compiled to WebAssembly ([sql.js](https://github.com/sql-js/sql.js)), joined by an in-page transport. Three phones can be cut off, slowed, made to lose frames or acknowledgements, restarted, and put on data saver, with a live event log, the server's messages table and a check that every phone matches it.

Simulated: the WebSocket (a function call replaces it), the HTTP sign-in (the page signs the tokens itself), IndexedDB (memory instead, same interface), and some timers (first retry after 2 s, cap 12 s). Everything is in browser memory and resets on reload. Build and test it with `npm run build:demo` and `npm run test:demo`; `npm run demo` serves it locally.

![The lab with Baraka offline: two messages waiting in the outbox, shown as sending](docs/screenshots/demo-offline.png)

![After a lost acknowledgement: one stored row per message, every phone matching the server](docs/screenshots/demo-exactly-once.png)

## The problem

Chat apps assume stable broadband. On a patchy mobile network, or when data is metered, messages vanish,
post twice, or arrive in a different order for different people. Worse, the screen claims things the app
cannot know: a tick that means "I tried", not "they got it".

Kikao treats the network as the thing that fails. A message is saved on your device before anything else,
it is retried until the server confirms it, and the server makes a retry harmless.

## What it does

- **Exactly-once delivery** from at-least-once retries plus a client-generated idempotency key (ULID).
- **One agreed order.** The server stamps each message with a per-room sequence number. Late, duplicate and
  lost frames all converge on the same log.
- **Reconnect and replay.** Each device remembers `last_seq` per room; after any drop the server sends only
  the gap. Backoff is exponential with jitter. A heartbeat catches half-open connections.
- **Honest status.** `sending` (in your outbox) → `sent` (stored by the server) → `delivered` (someone
  else's device has it) → `read`. Messages you write offline show as "sending" and are kept in IndexedDB,
  so they survive a reload.
- **Network lab.** A panel in the UI flips this browser to Offline, a 2G-like link (about 800 ms round trip,
  10% frame loss) or a flaky link, so you can watch it cope live.
- **Data saver.** Stops typing and presence traffic and slows the heartbeat. Messages and receipts still flow.
- **Installable PWA** with an offline app shell. Mobile-first, dark mode, large tap targets, `aria-live`
  message log, focus management, reduced-motion support.
- Channels, direct messages, typing indicators, presence, invite link, link-safe text with safe auto-linking.
- Display-name sign-in with an HMAC-signed session token. Deliberately minimal, see
  [scope limits](docs/CASE-STUDY.md#honest-scope-limits).

Left out on purpose: image attachments (text only), end-to-end encryption, push notifications to a closed
PWA, reactions.

<p>
  <img src="docs/screenshots/phone-offline.png" alt="Phone, offline: two messages saved on the device, shown as sending" width="240">
  <img src="docs/screenshots/phone-list.png" alt="Phone conversation list with an unread direct message" width="240">
  <img src="docs/screenshots/phone-back-online-dark.png" alt="Phone in dark mode after reconnecting: everything sent and read" width="240">
</p>

![Network lab in dark mode](docs/screenshots/network-lab-dark.png)

## Quick start

Needs Node 22.13 or newer (it uses the built-in `node:sqlite`). No other services.

```bash
git clone https://github.com/Victor-Wambua/kikao.git
cd kikao
npm ci
npm run build
npm start
```

The server prints an invite link, for example `http://localhost:3000/#/join/ABCD-2345`. Open it, pick a name,
then open the same link in a second browser profile (or a private window) with another name and start talking.

To see the point of it: in one window open **Network lab** (the connection chip), choose **Offline**, write a
few messages, then switch back to **Normal**. They arrive once, in order. Try **2G-like** and **Flaky** too.

`PORT=4000 npm start` changes the port. Data lives in `./.kikao-data/kikao.db`; set `KIKAO_DB=:memory:` for a
throwaway server. `npm run dev` rebuilds on change.

## How it works

```mermaid
flowchart LR
  subgraph Browser
    UI[Preact UI] --> E[Engine]
    E --> OB[(IndexedDB: outbox, message cache)]
    E --> CN[Connection: backoff, heartbeat]
    CN --> SIM[Network lab]
  end
  SIM -- JSON frames over WebSocket --> H[Hub: auth, rate limits, fan-out]
  H --> DB[(SQLite: rooms, members, messages, cursors)]
  H --- HTTP[HTTP: static files, sign-in, rooms]
```

- The **engine** (`packages/client/src/engine`) has no DOM and no framework. The socket, storage and clock are
  injected, so the same code runs in the browser, under fake timers, and in integration tests.
- The **server** keeps all durable state in SQLite. Sequence numbers are assigned in the same transaction as
  the insert, and `(author, key)` is unique, which is what makes retries safe. A server restart loses nothing
  that was acknowledged.
- Typing and presence are in memory only and never stored.

The frames, sequence diagrams, limits and close codes are in [docs/PROTOCOL.md](docs/PROTOCOL.md). The
reasoning, and the bugs found on the way, are in [docs/CASE-STUDY.md](docs/CASE-STUDY.md).

## Testing

```bash
npm test             # unit + integration (Vitest)
npm run test:e2e     # builds, then Playwright (needs: npx playwright install chromium)
npm run check        # lint, typecheck, tests, build
```

Real counts from the last run: **168 Vitest tests (135 unit, 33 integration) and 3 Playwright end-to-end
tests, plus 7 browser tests for the demo, all passing.** CI runs lint, typecheck, tests, build, e2e and the demo tests on Node 22 and Node 24.

| Layer       | What is covered                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | ULIDs, backoff schedule, frame validation, idempotent append and seq ordering, cursors, tokens, rate limiter, hub fan-out and backpressure with fake sockets, room log ordering and gaps, outbox retry schedule, reconnect and half-open detection under fake timers, network simulator, link-safe text                                                                                           |
| Integration | Real `ws` clients against a real server: offline send then reconnect is exactly-once; the same key resent across connections; server restart mid-session; shuffled and lossy frames (15% dropped) converge to one order; two devices of one user; receipts; replay, reset and history; REST rooms and DMs; oversize and rate-limited frames; half-open socket termination; CSP and path traversal |
| End to end  | Two browser contexts chatting while one goes offline and returns; an offline message surviving a reload; opening the app with the network off                                                                                                                                                                                                                                                     |

No test touches a third-party network.

## Project layout

```
packages/
  protocol/   frame types, limits, ULID, backoff, validation (shared)
  server/     SQLite repo, hub, auth, rate limits, HTTP + WebSocket
  client/
    src/engine/   outbox, room log, connection, network simulator, engine
    src/app, ui/  IndexedDB storage, Preact components
    public/       index.html, styles, manifest, service worker, icons
tests/        unit/, integration/, helpers/
e2e/          Playwright specs
scripts/      build, dev, icon generation
demo/         static demo: lab, shims for node:sqlite/node:crypto, build, browser tests
docs/         PROTOCOL.md, CASE-STUDY.md, screenshots/
```

## Configuration

| Variable       | Default                  | Meaning                        |
| -------------- | ------------------------ | ------------------------------ |
| `PORT`         | `3000`                   | HTTP and WebSocket port        |
| `HOST`         | `0.0.0.0`                | Bind address                   |
| `KIKAO_DB`     | `./.kikao-data/kikao.db` | SQLite file, or `:memory:`     |
| `KIKAO_INVITE` | generated, printed       | Workspace invite code          |
| `KIKAO_SECRET` | generated, stored in DB  | HMAC secret for session tokens |
| `KIKAO_STATIC` | `./dist/client`          | Built client directory         |

See `.env.example`. Nothing reads a `.env` file automatically; export the variables or put them before the command.

## Status and roadmap

Working and tested locally. Not hardened for the public internet: put it behind TLS, and replace the
display-name sign-in before real use. Known limits: no E2E encryption; the server can read messages; no
push notifications when the PWA is closed; text only; one SQLite writer; tested with one tab per browser
profile; the network lab is a model, not a measurement of a real 2G link.

Next steps:

1. Per-person sign-in (passkeys or one-time codes), session revocation, invite expiry.
2. Web Push for closed-tab notifications.
3. Background Sync to flush the outbox when the tab is closed, where browsers allow it.
4. Message retention and compaction for long-lived rooms.
5. Per-room leaders for sequence assignment, to run more than one server node.

## Author

Built by Victor Wambua, [portfolio](https://victor-wambua.github.io/victor-portfolio/) · [case studies](https://github.com/Victor-Wambua/case-studies)

MIT licensed, see [LICENSE](LICENSE).
