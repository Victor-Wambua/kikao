import type { ChatItem, MessageStatus } from '../engine/index.ts';
import { Alert, Check, CheckCheck, Clock } from './icons.tsx';
import { clock, hue } from './format.ts';
import { Rich } from './Rich.tsx';

const LABEL: Record<MessageStatus, string> = {
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not sent',
};

const FAILURE: Record<string, string> = {
  too_large: 'This message is too long.',
  invalid: 'The server could not accept this message.',
  forbidden: 'You are no longer in this conversation.',
  key_reuse: 'This message could not be sent.',
};

export function StatusIcon({ status }: { status: MessageStatus }) {
  const icon =
    status === 'sending' ? (
      <Clock width={14} height={14} />
    ) : status === 'sent' ? (
      <Check width={14} height={14} />
    ) : status === 'failed' ? (
      <Alert width={14} height={14} />
    ) : (
      <CheckCheck width={14} height={14} />
    );
  return (
    <span class={`status status-${status}`} data-status={status}>
      {icon}
      <span class="sr-only">{LABEL[status]}</span>
    </span>
  );
}

export function Bubble(props: {
  item: ChatItem;
  author: string;
  showAuthor: boolean;
  grouped: boolean;
  showCaption: boolean;
  onDiscard: (key: string) => void;
}) {
  const { item } = props;
  return (
    <li
      class={`msg ${item.mine ? 'msg-mine' : 'msg-theirs'}${props.grouped ? ' msg-grouped' : ''}`}
      data-testid="message"
      data-status={item.status ?? undefined}
      data-seq={item.seq ?? undefined}
    >
      {props.showAuthor && <span class={`msg-author a${hue(item.from)}`}>{props.author}</span>}
      <div class="bubble">
        <p class="msg-body">
          <Rich body={item.body} />
        </p>
        <span class="msg-meta">
          <time dateTime={new Date(item.ts).toISOString()}>{clock(item.ts)}</time>
          {item.status && <StatusIcon status={item.status} />}
        </span>
      </div>
      {item.mine && item.status === 'failed' && (
        <p class="msg-note msg-fail" role="alert">
          {FAILURE[item.failure ?? ''] ?? 'Not sent.'}{' '}
          <button type="button" class="link-btn" onClick={() => props.onDiscard(item.key)}>
            Remove
          </button>
        </p>
      )}
      {props.showCaption && item.status && item.status !== 'failed' && (
        <p class="msg-note" aria-hidden="true">
          {item.status === 'read' && item.readBy > 1
            ? `Read by ${item.readBy}`
            : LABEL[item.status]}
        </p>
      )}
    </li>
  );
}
