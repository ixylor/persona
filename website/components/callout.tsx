import { CircleDollarSign, Info, ShieldAlert, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

const kinds = {
  note: {
    icon: Info,
    label: 'Note',
    frame: 'border-ink/25 bg-ink/5 dark:border-skin/30 dark:bg-skin/5',
  },
  warning: { icon: TriangleAlert, label: 'Warning', frame: 'border-live/40 bg-live/5' },
  cost: { icon: CircleDollarSign, label: 'Cost', frame: 'border-copper/50 bg-copper/10' },
  security: {
    icon: ShieldAlert,
    label: 'Security',
    frame: 'border-ink/25 bg-ink/5 dark:border-skin/30 dark:bg-skin/5',
  },
} as const;

/** A highlighted aside in the docs. */
export function Callout({
  kind = 'note',
  title,
  children,
}: {
  /** What sort of aside: changes the icon and colour. */
  kind?: keyof typeof kinds;
  /** Optional heading; defaults to the kind's name. */
  title?: string;
  /** Body. */
  children: ReactNode;
}) {
  const { icon: Icon, label, frame } = kinds[kind];
  return (
    <aside className={cn('my-6 flex gap-3 rounded-xl border p-4', frame)}>
      <Icon className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden="true" />
      <div className="min-w-0 text-[0.9375rem] leading-7 [&>p]:m-0 [&>p+p]:mt-2">
        <p className="font-semibold">{title ?? label}</p>
        {children}
      </div>
    </aside>
  );
}
