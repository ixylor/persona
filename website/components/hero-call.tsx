'use client';

import { CircleAlert, CircleCheck, Mic, PhoneOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { HEAD_PATH } from '@/components/logo';
import { useReducedMotion } from '@/lib/use-reduced-motion';
import { cn } from '@/lib/utils';

type Provider = 'Anam' | 'Tavus';
type Phase = 'connecting' | 'live' | 'broken' | 'switching' | 'recovered';

interface Line {
  who: 'You' | 'Coach';
  text: string;
}

/** One scripted beat of the demo call. */
interface Beat {
  at: number;
  phase: Phase;
  provider: Provider;
  lines: Line[];
  speaking: boolean;
}

const you1: Line = { who: 'You', text: 'Can you help me prepare for tomorrow’s pitch?' };
const coach1: Line = {
  who: 'Coach',
  text: 'Of course. Start with the problem, in one sentence, before any numbers.',
};
const you2: Line = { who: 'You', text: 'Small teams lose deals because demos break.' };
const coach2: Line = { who: 'Coach', text: 'Good. Now say who feels that pain the most.' };

const beats: Beat[] = [
  { at: 0, phase: 'connecting', provider: 'Anam', lines: [], speaking: false },
  { at: 1200, phase: 'live', provider: 'Anam', lines: [you1], speaking: false },
  { at: 2300, phase: 'live', provider: 'Anam', lines: [you1, coach1], speaking: true },
  { at: 5200, phase: 'live', provider: 'Anam', lines: [you1, coach1, you2], speaking: false },
  { at: 6300, phase: 'broken', provider: 'Anam', lines: [you1, coach1, you2], speaking: false },
  { at: 8000, phase: 'switching', provider: 'Anam', lines: [you1, coach1, you2], speaking: false },
  {
    at: 9400,
    phase: 'recovered',
    provider: 'Tavus',
    lines: [you1, coach1, you2, coach2],
    speaking: true,
  },
  {
    at: 12800,
    phase: 'live',
    provider: 'Tavus',
    lines: [you1, coach1, you2, coach2],
    speaking: false,
  },
];
const LOOP_MS = 15000;
const STILL_FRAME = 6;
const barDelays = [
  '[animation-delay:0s]',
  '[animation-delay:0.12s]',
  '[animation-delay:0.24s]',
  '[animation-delay:0.36s]',
  '[animation-delay:0.48s]',
];

/** Props for {@link HeroCall}. */
export interface HeroCallProps {
  /** Muted video loop and poster frame per provider; without one the tile shows an illustration. */
  videos?: Partial<Record<Provider, { src: string; poster: string }>>;
}

/** Animated mock of a live avatar call that breaks on Anam and recovers on Tavus. */
export function HeroCall({ videos = {} }: HeroCallProps) {
  const reduced = useReducedMotion();
  const [index, setIndex] = useState(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (reduced) return;
    const run = () => {
      timers.current.forEach(clearTimeout);
      timers.current = beats.map((beat, i) =>
        setTimeout(() => {
          setIndex(i);
        }, beat.at),
      );
      timers.current.push(setTimeout(run, LOOP_MS));
    };
    run();
    return () => {
      timers.current.forEach(clearTimeout);
    };
  }, [reduced]);

  const beat = beats[reduced ? STILL_FRAME : index] ?? beats[0];
  const tavus = beat.provider === 'Tavus';
  const broken = beat.phase === 'broken' || beat.phase === 'switching';
  const clip = videos[beat.provider];

  useEffect(() => {
    const element = video.current;
    if (!element) return;
    if (broken || reduced) element.pause();
    // Autoplay can be refused (data saver, power mode); the poster frame stays up then.
    else void element.play().catch(() => undefined);
  }, [broken, reduced, clip]);

  return (
    <div
      className="on-ink relative w-full max-w-xl overflow-hidden rounded-2xl border border-ink-line bg-ink-deep shadow-[0_40px_80px_-30px_rgb(0_0_0/0.55)]"
      role="img"
      aria-label="Demo of a live avatar call. The Anam session's video stalls, the SDK reports the incident, switches the same call to Tavus and keeps the transcript."
    >
      <div className="flex items-center justify-between border-b border-ink-line px-4 py-3 text-xs text-ink-muted">
        <span className="flex items-center gap-2 font-medium text-ink-text">
          <span
            className={cn(
              'size-2 rounded-full',
              broken
                ? 'bg-live'
                : beat.phase === 'connecting'
                  ? 'bg-ink-muted'
                  : 'onair-dot bg-copper',
            )}
          />
          {beat.phase === 'connecting' ? 'Connecting…' : broken ? 'Media stalled' : 'Live'}
        </span>
        <span className="font-mono">persona: coach</span>
      </div>

      <div className="relative aspect-[16/10] overflow-hidden">
        <div
          className={cn(
            'absolute inset-0 transition-colors duration-700',
            tavus ? 'bg-[#2a4e3f]' : 'bg-ink-2',
          )}
        />
        <div className={cn('absolute inset-0', broken && 'glitch')}>
          {clip ? (
            <video
              ref={video}
              key={clip.src}
              src={clip.src}
              poster={clip.poster}
              muted
              loop
              playsInline
              autoPlay={!reduced}
              preload="auto"
              aria-hidden="true"
              className="h-full w-full object-cover"
            />
          ) : (
            <svg
              viewBox="0 0 64 64"
              className="absolute bottom-0 left-1/2 h-[92%] -translate-x-[58%]"
              aria-hidden="true"
            >
              <path d={HEAD_PATH} fill={tavus ? '#e9c5a2' : '#e2b893'} />
              <path d={HEAD_PATH} fill={tavus ? '#123842' : '#0f3039'} clipPath="url(#hero-hair)" />
              <defs>
                <clipPath id="hero-hair">
                  <rect x="0" y="0" width="64" height="24" />
                </clipPath>
              </defs>
            </svg>
          )}
        </div>
        {broken ? <div className="scanlines absolute inset-0" aria-hidden="true" /> : null}

        <span
          className={cn(
            'absolute top-3 left-3 rounded-md px-2 py-1 text-xs font-semibold transition-colors',
            tavus ? 'bg-skin text-ink-deep' : 'bg-copper text-ink-deep',
          )}
        >
          {beat.provider}
        </span>

        <div className="absolute right-4 bottom-4 flex h-8 items-end gap-1" aria-hidden="true">
          {barDelays.map((delay) => (
            <span
              key={delay}
              className={cn(
                'w-1.5 rounded-full bg-peach',
                delay,
                beat.speaking ? 'wave-bar h-full' : 'h-1.5 opacity-60',
              )}
            />
          ))}
        </div>

        {beat.phase === 'connecting' ? (
          <div className="absolute inset-0 flex items-center justify-center bg-ink-deep/60 font-display text-lg font-semibold text-ink-text">
            Connecting to Anam…
          </div>
        ) : null}

        <div className="absolute inset-x-3 bottom-3 flex flex-col gap-2 sm:right-auto sm:w-72">
          {broken ? (
            <div className="animate-in fade-in slide-in-from-bottom-2 rounded-lg border border-live/50 bg-ink-deep/90 p-3 text-xs text-ink-text shadow-lg duration-300">
              <p className="flex items-center gap-1.5 font-semibold text-[#ff9c85]">
                <CircleAlert className="size-3.5" aria-hidden="true" /> media_stall · Anam
              </p>
              <p className="mt-1 text-ink-muted">
                No video for 8.0 s.{' '}
                {beat.phase === 'switching' ? 'Stopping Anam, starting Tavus…' : 'Failing over.'}
              </p>
            </div>
          ) : null}
          {beat.phase === 'recovered' ? (
            <div className="animate-in fade-in slide-in-from-bottom-2 rounded-lg border border-copper/60 bg-ink-deep/90 p-3 text-xs text-ink-text shadow-lg duration-300">
              <p className="flex items-center gap-1.5 font-semibold text-skin">
                <CircleCheck className="size-3.5" aria-hidden="true" /> Recovered on Tavus · 1.4 s
              </p>
              <p className="mt-1 text-ink-muted">Same room. Transcript, input mode and mic kept.</p>
            </div>
          ) : null}
        </div>
      </div>

      <div className="min-h-44 space-y-2 border-t border-ink-line px-4 py-4 text-sm">
        {beat.lines.map((line, i) => (
          <p key={i} className="animate-in fade-in slide-in-from-bottom-1 duration-500">
            <span
              className={cn('mr-2 font-semibold', line.who === 'You' ? 'text-skin' : 'text-copper')}
            >
              {line.who}
            </span>
            <span className="text-ink-text/90">{line.text}</span>
          </p>
        ))}
      </div>

      <div
        className="flex items-center justify-center gap-3 border-t border-ink-line py-3"
        aria-hidden="true"
      >
        <span className="flex size-9 items-center justify-center rounded-full bg-ink-2 text-ink-text">
          <Mic className="size-4" />
        </span>
        <span className="rounded-full bg-ink-2 px-3 py-2 text-xs text-ink-muted">
          Hold space to talk
        </span>
        <span className="flex size-9 items-center justify-center rounded-full bg-live text-white">
          <PhoneOff className="size-4" />
        </span>
      </div>
    </div>
  );
}
