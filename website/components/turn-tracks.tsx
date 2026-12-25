import { cn } from '@/lib/utils';

type Kind = 'user' | 'pause' | 'avatar';

const tracks: readonly {
  title: string;
  parts: readonly { kind: Kind; text: string; share: number }[];
}[] = [
  {
    title: 'Hands-free: a pause ends the turn',
    parts: [
      { kind: 'user', text: '“I want to practise…”', share: 3 },
      { kind: 'pause', text: 'pause', share: 1.3 },
      { kind: 'avatar', text: 'The avatar answers', share: 4 },
    ],
  },
  {
    title: 'Push to talk: letting go ends the turn',
    parts: [
      { kind: 'user', text: '“I want to practise…”', share: 3 },
      { kind: 'pause', text: 'pause', share: 1.3 },
      { kind: 'user', text: '“…my pitch.”', share: 2 },
      { kind: 'avatar', text: 'It answers', share: 2 },
    ],
  },
];

const look: Record<Kind, string> = {
  user: 'bg-fill',
  pause:
    'justify-center bg-[repeating-linear-gradient(90deg,var(--border)_0_2px,transparent_2px_9px)]',
  avatar: 'bg-live text-live-foreground',
};

/** The same sentence in both input modes, drawn as two calls side by side. */
export function TurnTracks() {
  return (
    <div className="space-y-9">
      {tracks.map((track) => (
        <div key={track.title}>
          <h3 className="title-3">{track.title}</h3>
          <div className="mt-2.5 flex h-13 gap-[3px] overflow-hidden rounded-lg">
            {track.parts.map((part) => (
              <div
                key={part.text}
                style={{ flex: `${String(part.share)} 1 0` }}
                className={cn(
                  'flex min-w-0 items-center px-2 text-[clamp(0.8125rem,0.7rem+0.5vw,1.0625rem)] leading-tight font-medium sm:px-5',
                  look[part.kind],
                )}
              >
                {part.kind === 'pause' ? (
                  <span className="bg-background px-2 text-muted-foreground">{part.text}</span>
                ) : (
                  part.text
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
