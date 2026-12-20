import { MonitorSmartphone, Server } from 'lucide-react';
import { cn } from '@/lib/utils';

const sides = {
  backend: {
    icon: Server,
    label: 'Backend',
    detail: 'Python server · ixylor-persona',
    frame: 'border-copper/50 bg-copper/10',
  },
  frontend: {
    icon: MonitorSmartphone,
    label: 'Frontend',
    detail: 'Browser app · @ixylor/persona, @ixylor/persona-react',
    frame: 'border-ink/25 bg-ink/5 dark:border-skin/30 dark:bg-skin/5',
  },
} as const;

/** Which side of the app a docs page or section is about. */
export type Side = keyof typeof sides;

/**
 * A badge saying where the code on a page or section runs, so backend and frontend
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
    <p className={cn('my-4 flex flex-wrap gap-2', className)}>
      {list.map((key) => {
        const { icon: Icon, label, detail, frame } = sides[key];
        return (
          <span
            key={key}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm',
              frame,
            )}
          >
            <Icon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="font-semibold">{label}</span>
            <span className="text-muted-foreground">{detail}</span>
          </span>
        );
      })}
    </p>
  );
}
