'use client';

import {
  chooseServerLanguage,
  useServerLanguage,
  type ServerLanguage,
} from '@/lib/server-language';
import { cn } from '@/lib/utils';

const languages: readonly { id: ServerLanguage; label: string }[] = [
  { id: 'python', label: 'Python' },
  { id: 'node', label: 'Node.js' },
];

/** Chooses the language of the server examples, for the whole site. */
export function ServerSwitch({ className }: { className?: string }) {
  const active = useServerLanguage();
  return (
    <div
      role="group"
      aria-label="Server backend"
      className={cn('not-prose flex w-fit gap-1 rounded-full bg-fill p-1', className)}
    >
      {languages.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          aria-pressed={id === active}
          onClick={() => {
            chooseServerLanguage(id);
          }}
          className={cn(
            'min-h-9 rounded-full px-3.5 text-[0.875rem] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground',
            id === active
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
