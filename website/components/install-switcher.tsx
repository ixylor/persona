'use client';

import { useState } from 'react';
import { CopyButton } from '@/components/copy-button';
import { installs } from '@/lib/snippets';
import { cn } from '@/lib/utils';

/** Package-manager tabs with a copyable install command. */
export function InstallSwitcher() {
  const [active, setActive] = useState<(typeof installs)[number]['id']>('pip');
  const current = installs.find((item) => item.id === active) ?? installs[0];
  return (
    <div className="w-full max-w-lg rounded-xl border border-ink-line bg-ink-deep/70 text-ink-text">
      <div
        role="tablist"
        aria-label="Package manager"
        className="flex gap-1 border-b border-ink-line px-2 pt-2"
      >
        {installs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={item.id === active}
            onClick={() => {
              setActive(item.id);
            }}
            className={cn(
              '-mb-px rounded-t-md border-b-2 px-3 py-1.5 font-mono text-xs transition-colors',
              item.id === active
                ? 'border-copper text-ink-text'
                : 'border-transparent text-ink-muted hover:text-ink-text',
            )}
          >
            {item.label}
            <span className="sr-only"> ({item.side})</span>
          </button>
        ))}
      </div>
      <p className="px-4 pt-2 text-xs text-ink-muted">
        {current.side === 'backend'
          ? 'Backend · on your Python server'
          : 'Frontend · in your browser app'}
      </p>
      <div role="tabpanel" className="flex items-center justify-between gap-3 py-2 pr-2 pl-4">
        <code className="overflow-x-auto font-mono text-sm whitespace-nowrap">
          <span className="text-copper select-none">$ </span>
          {current.command}
        </code>
        <CopyButton
          text={current.command}
          label="install command"
          className="shrink-0 text-ink-muted hover:bg-white/10 hover:text-white"
        />
      </div>
    </div>
  );
}
