'use client';

import { LoaderCircle, Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ProviderLogo } from '@/components/logos';
import { useReducedMotion } from '@/lib/use-reduced-motion';
import { cn } from '@/lib/utils';

/** Length of the demo call in milliseconds. */
const LENGTH = 16_000;
/** Where visitors who prefer reduced motion find the call: after the switch, whole transcript. */
const STILL = 12_500;

/** The three parts of the call, as shares of its length. They are also the timeline's buttons. */
const parts = [
  { id: 'first', from: 0, to: 0.375, title: 'Anam answers', detail: 'Your LLM writes the replies' },
  { id: 'stall', from: 0.375, to: 0.625, title: 'Video stalls', detail: 'No new frame for 8 s' },
  {
    id: 'next',
    from: 0.625,
    to: 1,
    title: 'Tavus takes over',
    detail: 'Same room, same transcript',
  },
] as const;

const lines = [
  { at: 0, who: 'You', text: 'Can you help me prepare for tomorrow’s pitch?' },
  { at: 0.06, who: 'Coach', text: 'Of course. Start with the problem, in one sentence.' },
  { at: 0.28, who: 'You', text: 'Small teams lose deals because demos break.' },
  { at: 0.7, who: 'Coach', text: 'Good. Now say who feels that pain the most.' },
] as const;

const BARS = 128;
/** Bar heights of the voice line: speech while a provider is live, almost nothing in the stall. */
type Part = (typeof parts)[number]['id'];

const bars = Array.from({ length: BARS }, (_, i): { part: Part; height: number } => {
  const at = i / BARS;
  const part: Part = at < 0.375 ? 'first' : at < 0.625 ? 'stall' : 'next';
  if (part === 'stall') return { part, height: 4 };
  const phrase = Math.abs(Math.sin(i * 0.19 + 0.6));
  const syllable = Math.abs(Math.sin(i * 1.7) * 0.6 + Math.sin(i * 0.83) * 0.4);
  return { part, height: Math.round(8 + 80 * phrase * (0.25 + 0.75 * syllable)) };
});
const barColour = { first: 'fill-live', stall: 'fill-trouble', next: 'fill-live' } as const;

/** The voice line: grey for the whole call, or in colour for the part that has played. */
function VoiceBars({ played = false, className }: { played?: boolean; className?: string }) {
  return (
    <svg
      viewBox={`0 0 ${BARS * 10} 96`}
      preserveAspectRatio="none"
      className={cn('absolute inset-0 size-full', className)}
      aria-hidden="true"
    >
      {bars.map((bar, i) => (
        <rect
          key={i}
          x={i * 10 + 3}
          y={48 - bar.height / 2}
          width="4"
          height={bar.height}
          className={played ? barColour[bar.part] : 'fill-border'}
        />
      ))}
    </svg>
  );
}

/** Real footage from calls made through the SDK's example app. */
const footage = {
  first: { src: '/video/anam.mp4', poster: '/video/anam-poster.jpg' },
  next: { src: '/video/tavus.mp4', poster: '/video/tavus-poster.jpg' },
} as const;

/**
 * The hero: a demo call that stalls on Anam and carries on with Tavus. The voice line under it is
 * the call's timeline: its parts are buttons, and the whole thing can be paused.
 */
export function CallDemo({
  children,
}: {
  /** Headline and buttons, beside the call. */ children: React.ReactNode;
}) {
  const reduced = useReducedMotion();
  const [choice, setChoice] = useState<boolean | null>(null);
  const playing = choice ?? !reduced;
  const [moment, setMoment] = useState(0);
  const clock = useRef(0);
  const voice = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLVideoElement>(null);
  const next = useRef<HTMLVideoElement>(null);

  // Position on the timeline when nothing has been played yet and motion is off.
  const at = reduced && choice === null && moment === 0 ? STILL / LENGTH : moment;
  const part = parts.find((item) => at < item.to) ?? parts[2];
  const stalled = part.id === 'stall';
  const moved = part.id === 'next';

  function show(share: number) {
    clock.current = share * LENGTH;
    voice.current?.style.setProperty('--t', String(share));
    setMoment(share);
  }

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    let shown = -1;
    const tick = (now: number) => {
      // A hidden tab stops the frames; do not jump ahead when it comes back.
      clock.current = (clock.current + Math.min(now - last, 100)) % LENGTH;
      last = now;
      const share = clock.current / LENGTH;
      voice.current?.style.setProperty('--t', String(share));
      // React only needs to know about whole steps, not every frame.
      const step = Math.floor(share * 50);
      if (step !== shown) {
        shown = step;
        setMoment(share);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [playing]);

  useEffect(() => {
    // Autoplay can be refused (data saver, power mode); the poster frame stays up then.
    const run = (video: HTMLVideoElement | null, on: boolean) => {
      if (on) void video?.play().catch(() => undefined);
      else video?.pause();
    };
    run(first.current, playing && part.id === 'first');
    run(next.current, playing && moved);
  }, [playing, part.id, moved]);

  return (
    <>
      <div className="page grid items-center gap-x-14 gap-y-10 pt-12 pb-10 lg:grid-cols-2 lg:pt-18 lg:pb-14">
        <div className="min-w-0">{children}</div>

        <div
          role="group"
          aria-label="Demo call"
          className="min-w-0 overflow-hidden rounded-2xl border bg-card"
        >
          <p className="sr-only">
            A demo of one call. The avatar’s video stalls on Anam, the SDK moves the call to Tavus,
            and the transcript stays.
          </p>
          <div className="relative aspect-[16/10] overflow-hidden">
            <video
              ref={first}
              src={footage.first.src}
              poster={footage.first.poster}
              muted
              loop
              playsInline
              preload="metadata"
              aria-hidden="true"
              tabIndex={-1}
              className={cn(
                'absolute inset-0 size-full object-cover transition-[filter] duration-300',
                part.id !== 'first' && 'call-stalled',
              )}
            />
            <video
              ref={next}
              src={footage.next.src}
              poster={footage.next.poster}
              muted
              loop
              playsInline
              preload="metadata"
              aria-hidden="true"
              tabIndex={-1}
              data-on={moved}
              className="call-next absolute inset-0 size-full object-cover"
            />

            {stalled ? (
              <p className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-center font-display text-xl font-semibold text-white">
                <LoaderCircle className="spin size-8" aria-hidden="true" />
                {at < 0.52 ? 'No new video for 8 s' : 'Moving the call to Tavus'}
              </p>
            ) : null}

            <span
              className={cn(
                'absolute bottom-4 left-4 inline-flex h-9 items-center rounded-full bg-white px-4 text-[#17181c]',
              )}
            >
              <ProviderLogo name={moved ? 'Tavus' : 'Anam'} className="h-3.5" />
            </span>
            <button
              type="button"
              onClick={() => {
                if (at !== moment) show(at);
                setChoice(!playing);
              }}
              aria-label={playing ? 'Pause the demo' : 'Play the demo'}
              className="absolute right-4 bottom-4 inline-flex size-11 items-center justify-center rounded-full bg-white text-[#17181c] transition-opacity hover:opacity-85"
            >
              {playing ? (
                <Pause className="size-5 fill-current" aria-hidden="true" />
              ) : (
                <Play className="size-5 translate-x-px fill-current" aria-hidden="true" />
              )}
            </button>
          </div>

          <ul
            className="space-y-1.5 px-5 py-4 text-[0.9375rem] leading-snug"
            aria-label="Transcript"
          >
            {lines.map((line) => (
              <li
                key={line.at}
                className={cn(
                  'grid grid-cols-[3.5rem_1fr] transition-opacity duration-300',
                  at < line.at && 'opacity-0',
                )}
              >
                <span className={cn('font-semibold', line.who === 'Coach' && 'text-live')}>
                  {line.who}
                </span>
                {line.text}
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* The call's timeline: the voice line, then its parts. */}
      <div className="page pb-10 lg:pb-14">
        <div
          ref={voice}
          className="relative h-14 lg:h-18"
          style={{ '--t': at } as React.CSSProperties}
        >
          <VoiceBars />
          <VoiceBars played className="voice-played" />
          <span className="voice-head absolute inset-y-0 w-px bg-foreground" aria-hidden="true" />
        </div>
        <div
          role="group"
          aria-label="Jump to a part of the demo"
          className="grid grid-cols-[3fr_2fr_3fr]"
        >
          {parts.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === part.id}
              onClick={() => {
                show(item.from + 0.005);
              }}
              className={cn(
                'min-h-12 rounded-md py-2 pr-2 text-left leading-tight transition-colors hover:text-foreground',
                item.id === part.id ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              <span className="block font-display text-[clamp(0.875rem,0.75rem+0.5vw,1.0625rem)] font-semibold">
                {item.title}
              </span>
              <span className="mt-0.5 hidden text-sm sm:block">{item.detail}</span>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
