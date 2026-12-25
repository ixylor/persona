import { AppWindow, Server } from 'lucide-react';
import { cn } from '@/lib/utils';

const sides = {
  backend: { icon: Server, label: 'Backend', detail: 'Your server, in Python or Node.js' },
  frontend: {
    icon: AppWindow,
    label: 'Frontend',
    detail: 'Browser app, @ixylor/persona and @ixylor/persona-react',
  },
} as const;

/** Which side of the app a docs page or section is about. */
export type Side = keyof typeof sides;

/**
 * A line saying where the code on a page or section runs, so backend and frontend
 * instructions are never confused. Pass both sides for pages that cover the whole flow.
 */
export function SideBadge({
  side,
  className,
}: {
  /** One side, or both for pages that span the server and the browser. */
  side: Side | readonly Side[];
  /** Extra classes for the wrapper. */
  className?: string;
}) {
  const list: readonly Side[] = typeof side === 'string' ? [side] : side;
  return (
    <ul className={cn('not-prose my-5 space-y-1.5 text-[0.9375rem] leading-snug', className)}>
      {list.map((key) => {
        const { icon: Icon, label, detail } = sides[key];
        return (
          <li key={key} className="flex gap-2.5">
            <Icon className="mt-0.5 size-4 shrink-0 text-link" aria-hidden="true" />
            <span>
              <strong className="font-bold">{label}</strong>{' '}
              <span className="text-muted-foreground">{detail}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
