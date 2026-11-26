import { segments } from './text.ts';

/** Message text: plain text nodes plus safe anchors. Never HTML. */
export function Rich({ body }: { body: string }) {
  return (
    <>
      {segments(body).map((s, i) =>
        s.type === 'text' ? (
          s.text
        ) : (
          <a key={i} href={s.href} target="_blank" rel="noopener noreferrer nofollow ugc">
            {s.text}
          </a>
        ),
      )}
    </>
  );
}
