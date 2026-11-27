import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import initSqlJs from 'sql.js';
import { provideSqlJs } from '../shims/sqlite.ts';
import { useLabVersion } from './hooks.ts';
import { Lab } from './lab.ts';
import { Phone } from './Phone.tsx';
import { Check, EventLog, StoredRows, TryThis } from './Panels.tsx';

const REPO = 'https://github.com/Victor-Wambua/kikao';

async function boot(): Promise<Lab> {
  const res = await fetch('./sql-wasm.wasm');
  if (!res.ok) throw new Error(`could not load the SQLite module (${res.status})`);
  provideSqlJs(await initSqlJs({ wasmBinary: await res.arrayBuffer() }));
  const lab = new Lab();
  await lab.start();
  return lab;
}

function Banner() {
  return (
    <aside class="banner" aria-label="About this demo">
      <p>
        <strong>Static demo.</strong> Runs in your browser on invented data; nothing is sent
        anywhere. The real project is a Node chat server (WebSocket, SQLite) with an installable PWA
        client: <a href={REPO}>repository</a> and <a href={`${REPO}#readme`}>README</a>.
      </p>
    </aside>
  );
}

function HowItWorks() {
  return (
    <section class="how" aria-labelledby="how-h">
      <h2 id="how-h">How this demo works</h2>
      <div class="how-grid">
        <div>
          <h3>Approach: the real code, in the page</h3>
          <p>
            Each phone is the project’s real client engine: the outbox, retry timers, reconnect
            backoff, heartbeat, replay by <code>last_seq</code> and the message log. The server is
            the project’s real <code>Hub</code> and <code>Repo</code> classes, unchanged, running on
            SQLite compiled to WebAssembly (sql.js) with the real schema. Frames are the real JSON
            frames.
          </p>
          <p>
            The link menu uses the engine’s own network simulator. The packet-loss slider and the
            acknowledgement switch sit on the wire below it, and the event log reads what crosses.
          </p>
        </div>
        <div>
          <h3>Simulated, and not shown</h3>
          <ul>
            <li>
              A function call replaces the WebSocket. No sockets, TLS or real latency are involved.
            </li>
            <li>
              The HTTP layer is skipped: the page signs each phone’s session token itself, with the
              real token code and a JavaScript SHA-256 that tests check against Node’s.
            </li>
            <li>
              Storage is in memory instead of IndexedDB, behind the same interface. Reloading this
              page resets everything.
            </li>
            <li>
              Retry timers are shortened: first retry after 2 s instead of 5 s, cap 12 s instead of
              30 s. Link profiles are a model, not a measurement of a real 2G network.
            </li>
            <li>
              Channels, direct messages, invite links and the installable app shell are not shown.
            </li>
          </ul>
        </div>
        <div>
          <h3>Run the real thing</h3>
          <pre>
            <code>{`git clone ${REPO}.git
cd kikao
npm ci
npm run build
npm start`}</code>
          </pre>
          <p>
            Needs Node 22.13 or newer. The server prints an invite link; open it in two browser
            profiles. Everything on this page is in your browser’s memory and is gone when you close
            the tab.
          </p>
        </div>
      </div>
    </section>
  );
}

function Lobby({ lab, onReset }: { lab: Lab; onReset: () => void }) {
  useLabVersion(lab);
  const names = new Map(lab.phones.map((p) => [p.user.id, p.user.name]));
  return (
    <>
      <div class="intro">
        <p class="lede">
          Three phones, one server, one bad network. Cut a connection, lose a reply, then check that
          every message still lands exactly once.
        </p>
        <button type="button" class="btn" onClick={onReset} data-testid="reset">
          Reset demo
        </button>
      </div>
      <div class="layout">
        <div class="rail">
          <TryThis lab={lab} />
        </div>
        <div class="stage">
          <Check lab={lab} />
          <div class="phones">
            {lab.phones.map((p) => (
              <Phone key={p.id} lab={lab} phone={p} names={names} />
            ))}
          </div>
          <div class="under">
            <EventLog lab={lab} />
            <StoredRows lab={lab} />
          </div>
        </div>
      </div>
    </>
  );
}

function App() {
  const [lab, setLab] = useState<Lab | null>(null);
  const [error, setError] = useState('');
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live: Lab | null = null;
    let cancelled = false;
    boot().then(
      (l) => {
        if (cancelled) return l.dispose();
        live = l;
        setLab(l);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
      live?.dispose();
    };
  }, [round]);

  return (
    <>
      <Banner />
      <header class="top">
        <h1>Kikao network lab</h1>
        <p class="sub">Team chat built for unreliable connections</p>
      </header>
      <main id="main">
        {error && (
          <p class="error" role="alert">
            The demo could not start: {error}. It needs WebAssembly; try a current browser.
          </p>
        )}
        {!lab && !error && (
          <p class="loading" role="status">
            Starting the server in your browser…
          </p>
        )}
        {lab && (
          <Lobby
            lab={lab}
            onReset={() => {
              setLab(null);
              setRound((n) => n + 1);
            }}
          />
        )}
        <HowItWorks />
      </main>
      <footer class="foot">
        <p>
          Built by Victor Wambua. <a href={REPO}>Source on GitHub</a>. MIT licensed. SQLite runs
          through <a href="https://github.com/sql-js/sql.js">sql.js</a> (MIT), shipped with this
          page.
        </p>
      </footer>
    </>
  );
}

render(<App />, document.getElementById('root') as HTMLElement);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  });
}
