'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';

/** One event on the line. */
export interface CallEvent {
  /** Name your server receives. */
  name: string;
  /** What happened, in plain words. */
  title: string;
  /** What to know about it. */
  body: string;
  /** Highlighted handler code. */
  html: string;
}

/** The events as buttons on a line (wrapped buttons on small screens), and the chosen one below. */
export function EventLine({ events }: { events: readonly CallEvent[] }) {
  const [active, setActive] = useState(5);
  const event = events[active];
  return (
    <div>
      <div
        role="group"
        aria-label="Events of a call"
        className="flex flex-wrap gap-2 lg:grid lg:grid-cols-9 lg:gap-0 lg:border-t lg:border-t-muted-foreground"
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
              'relative flex min-h-11 items-center gap-2 rounded-full border px-4 font-mono text-sm font-medium transition-colors lg:min-h-14 lg:rounded-md lg:border-0 lg:px-0 lg:pt-3',
              i === active
                ? 'max-lg:border-foreground max-lg:ring-1 max-lg:ring-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'absolute -top-1.5 left-0 hidden size-[0.6875rem] rounded-full border-2 lg:block',
                i === active ? 'border-live bg-live' : 'border-muted-foreground bg-muted',
              )}
            />
            {item.name}
          </button>
        ))}
      </div>
      <div className="mt-8 grid items-start gap-x-14 gap-y-8 lg:mt-10 lg:grid-cols-[1fr_1.25fr]">
        <div aria-live="polite" className="lg:min-h-40">
          <h3 className="font-display text-[clamp(1.35rem,1.1rem+1vw,1.7rem)] leading-[1.2] font-semibold tracking-tight">
            {event.title}
          </h3>
          <p className="mt-2 text-muted-foreground">{event.body}</p>
        </div>
        <figure className="min-w-0 overflow-hidden rounded-lg border bg-code">
          <figcaption className="border-b px-5 py-3 text-sm text-muted-foreground">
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
