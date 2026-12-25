import { CircleDollarSign, Info, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

const kinds = {
  note: { icon: Info, label: 'Note', frame: 'bg-muted', badge: 'text-link' },
  warning: {
    icon: TriangleAlert,
    label: 'Warning',
    frame: 'bg-muted',
    badge: 'text-trouble',
  },
  cost: { icon: CircleDollarSign, label: 'Cost', frame: 'bg-muted', badge: 'text-foreground' },
  security: { icon: ShieldCheck, label: 'Security', frame: 'bg-muted', badge: 'text-foreground' },
} as const;

/** A highlighted aside in the docs. */
export function Callout({
  kind = 'note',
  title,
  children,
}: {
  /** What sort of aside: changes the icon. */
  kind?: keyof typeof kinds;
  /** Optional heading; defaults to the kind's name. */
  title?: string;
  /** Body. */
  children: ReactNode;
}) {
  const { icon: Icon, label, frame, badge } = kinds[kind];
  return (
    <aside className={cn('my-7 flex gap-3 rounded-lg p-5', frame)}>
      <span
        className={cn('flex size-7 shrink-0 items-center justify-center', badge)}
        aria-hidden="true"
      >
        <Icon className="size-5" />
      </span>
      <div className="min-w-0 text-base leading-7 [&>p]:m-0 [&>p+p]:mt-1">
        <p className="font-display text-lg font-semibold">{title ?? label}</p>
        {children}
      </div>
    </aside>
  );
}
