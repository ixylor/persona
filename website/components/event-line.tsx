'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';

/** One event on the line. */
export interface CallEvent {
  /** Name your server receives. */
  name: string;
  /** Colour of the dot: plain, trouble for the user, or a change in the call. */
  tone: 'plain' | 'trouble' | 'change';
  /** What happened, in plain words. */
  title: string;
  /** What to know about it. */
  body: string;
  /** Highlighted handler code. */
  html: string;
}

const dot = { plain: 'bg-white', trouble: 'bg-coral', change: 'bg-pink' } as const;

/** The events as buttons on a line (wrapped buttons on small screens), and the chosen one below. */
export function EventLine({ events }: { events: readonly CallEvent[] }) {
  const [active, setActive] = useState(5);
  const event = events[active];
  return (
    <div>
      <div
        role="group"
        aria-label="Events of a call"
        className="flex flex-wrap gap-2 lg:grid lg:grid-cols-9 lg:gap-0 lg:border-t-[5px]"
      >
        {events.map((item, i) => (
          <button
            key={item.name}
            type="button"
            aria-pressed={i === active}
            onClick={() => {
              setActive(i);
            }}
            className={cn(
              'relative flex min-h-11 items-center gap-2 rounded-full border-2 px-4 font-mono text-sm font-semibold transition-colors lg:min-h-16 lg:rounded-md lg:border-0 lg:px-0 lg:pt-4',
              i === active
                ? 'max-lg:border-white max-lg:bg-white max-lg:text-ink'
                : 'text-muted-foreground hover:text-white',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'size-3 shrink-0 rounded-full transition-[scale] lg:absolute lg:-top-[1.0625rem] lg:left-0 lg:size-7 lg:border-[5px] lg:border-cobalt',
                dot[item.tone],
                i === active && 'max-lg:ring-2 max-lg:ring-ink lg:scale-140',
              )}
            />
            {item.name}
          </button>
        ))}
      </div>
      <div className="mt-8 grid items-start gap-x-14 gap-y-8 lg:mt-10 lg:grid-cols-[1fr_1.25fr]">
        <div aria-live="polite" className="lg:min-h-40">
          <h3 className="font-display text-[clamp(1.6rem,1.2rem+1.6vw,2.4rem)] leading-[1.1] font-black tracking-tight">
            {event.title}
          </h3>
          <p className="mt-3 text-lg text-muted-foreground">{event.body}</p>
        </div>
        <figure className="field-ink min-w-0 overflow-hidden rounded-lg">
          <figcaption className="border-b px-5 py-3 text-sm font-semibold">
            app.py, backend
          </figcaption>
          <div
            className="overflow-x-auto py-4 font-mono text-[0.875rem] leading-6 [&_pre]:min-w-max"
            dangerouslySetInnerHTML={{ __html: event.html }}
          />
        </figure>
      </div>
    </div>
  );
}
