'use client';

import { cn } from '@/lib/utils';

/** A row of round buttons, of which one is on. Used by the demos on the landing page. */
export function ChoiceRow({
  label,
  options,
  active,
  onChoose,
  className,
}: {
  /** Accessible name of the group. */
  label: string;
  /** Button texts, in order. */
  options: readonly string[];
  /** Index of the button that is on. */
  active: number;
  /** Called with the index of the chosen button. */
  onChoose: (index: number) => void;
  /** Extra classes on the row. */
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn('flex flex-wrap gap-2', className)}>
      {options.map((option, i) => (
        <button
          key={option}
          type="button"
          aria-pressed={i === active}
          onClick={() => {
            onChoose(i);
          }}
          className={cn(
            'min-h-11 rounded-full border bg-background px-4 font-medium transition-colors',
            i === active
              ? 'border-foreground ring-1 ring-foreground'
              : 'hover:border-muted-foreground',
          )}
        >
          {option}
        </button>
      ))}
    </div>
  );
}
