import { CircleDollarSign, Info, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

const kinds = {
  note: { icon: Info, label: 'Note', frame: 'bg-muted', badge: 'bg-cobalt text-white' },
  warning: {
    icon: TriangleAlert,
    label: 'Warning',
    frame: 'bg-[#ffe9e4] dark:bg-[#4a2230]',
    badge: 'bg-coral text-ink',
  },
  cost: { icon: CircleDollarSign, label: 'Cost', frame: 'bg-accent', badge: 'bg-pink text-ink' },
  security: { icon: ShieldCheck, label: 'Security', frame: 'bg-muted', badge: 'bg-ink text-white' },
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
  const { icon: Icon, label, frame, badge } = kinds[kind];
  return (
    <aside className={cn('my-7 flex gap-4 rounded-lg p-5', frame)}>
      <span
        className={cn('flex size-9 shrink-0 items-center justify-center rounded-full', badge)}
        aria-hidden="true"
      >
        <Icon className="size-5" />
      </span>
      <div className="min-w-0 text-base leading-7 [&>p]:m-0 [&>p+p]:mt-1">
        <p className="font-display text-lg font-extrabold">{title ?? label}</p>
        {children}
      </div>
    </aside>
  );
}
