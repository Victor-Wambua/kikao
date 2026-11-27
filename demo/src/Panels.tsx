import { useState } from 'preact/hooks';
import type { Lab } from './lab.ts';

const mmss = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export function TryThis({ lab }: { lab: Lab }) {
  const [amina, baraka, chebet] = lab.phones;
  if (!amina || !baraka || !chebet) return null;
  const cut = baraka.profile === 'offline';
  const acks = chebet.wire.dropAcks;
  const rough = amina.profile === '2g' && amina.wire.loss >= 0.4;
  const saver = chebet.saver;
  return (
    <section class="try" aria-labelledby="try-h">
      <h2 id="try-h">Try this</h2>
      <ol>
        <li>
          <p>
            <strong>Write while offline.</strong> Cut Baraka’s link, send two messages from Baraka’s
            phone, then restore it. They arrive once, in order.
          </p>
          <button
            type="button"
            class="btn"
            onClick={() => lab.setProfile(baraka.id, cut ? 'normal' : 'offline')}
          >
            {cut ? 'Restore Baraka’s link' : 'Cut Baraka’s link'}
          </button>
        </li>
        <li>
          <p>
            <strong>Lose the confirmation.</strong> Drop the server’s acknowledgements to Chebet and
            send a message. Chebet resends with growing gaps and the server recognises the key and
            stores nothing twice. Within 15 seconds a heartbeat settles it; if that comes first
            there is no resend to see, so try again.
          </p>
          <button type="button" class="btn" onClick={() => lab.setDropAcks(chebet.id, !acks)}>
            {acks ? 'Restore Chebet’s acknowledgements' : 'Drop Chebet’s acknowledgements'}
          </button>
        </li>
        <li>
          <p>
            <strong>Bad network.</strong> Put Amina on a 2G-like link with 40% extra loss and send
            five messages quickly. Count and order stay right.
          </p>
          <button
            type="button"
            class="btn"
            onClick={() => {
              lab.setProfile(amina.id, rough ? 'normal' : '2g');
              lab.setLoss(amina.id, rough ? 0 : 0.4);
            }}
          >
            {rough ? 'Restore Amina’s link' : 'Roughen Amina’s link'}
          </button>
        </li>
        <li>
          <p>
            <strong>Close the app.</strong> With Baraka cut off and a message waiting, restart
            Baraka’s app. The message is still in the outbox, then goes out once on restore.
          </p>
          <button type="button" class="btn" onClick={() => void lab.restart(baraka.id)}>
            Restart Baraka’s app
          </button>
        </li>
        <li>
          <p>
            <strong>Spend less data.</strong> Turn on data saver for Chebet and compare the Sent and
            Received figures with Amina’s after a minute.
          </p>
          <button type="button" class="btn" onClick={() => lab.setSaver(chebet.id, !saver)}>
            {saver ? 'Turn off Chebet’s data saver' : 'Turn on Chebet’s data saver'}
          </button>
        </li>
      </ol>
    </section>
  );
}

export function Check({ lab }: { lab: Lab }) {
  const v = lab.verdict();
  const s = lab.server();
  return (
    <section class="check-panel" aria-labelledby="check-h">
      <div class="check-main">
        <h2 id="check-h">Do the phones agree?</h2>
        <p
          class={`verdict ${v.ok ? 'ok' : 'wait'}`}
          role="status"
          data-testid="verdict"
          data-ok={v.ok}
        >
          <strong>{v.ok ? 'Match.' : 'Waiting.'}</strong> {v.summary}
        </p>
        <p class="fine">
          Checked live: each phone’s message keys against the rows in the server’s table.
        </p>
      </div>
      <div class="check-server">
        <h2 id="server-h">Server</h2>
        <dl class="kv" aria-labelledby="server-h" data-testid="server">
          <div>
            <dt>Rows in table</dt>
            <dd data-testid="srv-count">{s.count}</dd>
          </div>
          <div>
            <dt>Stored this session</dt>
            <dd data-testid="srv-stored">{s.stats.messagesStored}</dd>
          </div>
          <div>
            <dt>Resends recognised</dt>
            <dd data-testid="srv-dups">{s.stats.duplicatesAbsorbed}</dd>
          </div>
          <div>
            <dt>Phones connected</dt>
            <dd>{s.connections}</dd>
          </div>
          <div>
            <dt>Frames in / out</dt>
            <dd>
              {s.stats.framesIn} / {s.stats.framesOut}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}

export function EventLog({ lab }: { lab: Lab }) {
  const [noisy, setNoisy] = useState(false);
  const rows = lab.events
    .filter((e) => noisy || e.kind !== 'minor')
    .slice(-120)
    .reverse();
  return (
    <section class="log" aria-labelledby="log-h">
      <div class="log-head">
        <h2 id="log-h">Event log</h2>
        <label class="check">
          <input
            type="checkbox"
            checked={noisy}
            onChange={(e) => setNoisy(e.currentTarget.checked)}
          />
          <span>Show heartbeat, typing and receipts</span>
        </label>
      </div>
      <p class="fine">
        Newest first. It lists frames that reached the server or a phone; frames lost in transit are
        counted on each phone.
      </p>
      <div class="scroll" tabIndex={0} role="region" aria-label="Event log entries">
        <table data-testid="events">
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Who</th>
              <th scope="col">What happened</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id} class={`ev ev-${e.kind}`}>
                <td class="t">{mmss(e.at)}</td>
                <td class="w">{e.who}</td>
                <td>{e.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function StoredRows({ lab }: { lab: Lab }) {
  const s = lab.server();
  const rows = [...s.log].reverse();
  return (
    <section class="rows" aria-labelledby="rows-h">
      <h2 id="rows-h">Server’s messages table</h2>
      <p class="fine">
        One row per message. The table’s unique (author, key) constraint is what makes a resend
        harmless.
      </p>
      <div
        class="scroll"
        tabIndex={0}
        role="region"
        aria-label="Rows in the server’s messages table"
      >
        <table data-testid="rows">
          <thead>
            <tr>
              <th scope="col">Seq</th>
              <th scope="col">Author</th>
              <th scope="col">Key</th>
              <th scope="col">Body</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.seq}>
                <td class="num">{m.seq}</td>
                <td>{s.names.get(m.from) ?? '?'}</td>
                <td class="mono">…{m.key.slice(-4)}</td>
                <td>{m.body}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
