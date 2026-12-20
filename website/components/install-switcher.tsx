'use client';

import { useState } from 'react';
import { CopyButton } from '@/components/copy-button';
import { installs } from '@/lib/snippets';
import { cn } from '@/lib/utils';

type Side = (typeof installs)[number]['side'];

const cards: { side: Side; step: string; title: string; detail: string }[] = [
  { side: 'backend', step: '1', title: 'Backend', detail: 'FastAPI server' },
  { side: 'frontend', step: '2', title: 'Frontend', detail: 'Next.js or React app' },
];

/** One install card for one side, with package-manager tabs (alternatives) and a copy button. */
function InstallCard({ side, step, title, detail }: (typeof cards)[number]) {
  const options = installs.filter((item) => item.side === side);
  const [active, setActive] = useState<string>(options[0].id);
  const current = options.find((item) => item.id === active) ?? options[0];
  return (
    <div className="min-w-0 rounded-lg border border-ink-line bg-ink-deep/70 text-ink-text">
      <div className="flex items-center justify-between gap-3 border-b border-ink-line px-4 pt-2">
        <p className="flex items-baseline gap-2 pb-2 text-sm">
          <span className="flex size-5 items-center justify-center rounded-full bg-copper text-xs font-bold text-ink-deep">
            {step}
          </span>
          <span className="font-semibold">{title}</span>
          <span className="text-ink-muted">{detail}</span>
        </p>
        <div role="tablist" aria-label={`${title} package manager`} className="flex gap-1">
          {options.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === current.id}
              onClick={() => {
                setActive(item.id);
              }}
              className={cn(
                '-mb-px rounded-t-md border-b-2 px-2.5 py-1.5 font-mono text-xs transition-colors',
                item.id === current.id
                  ? 'border-copper text-ink-text'
                  : 'border-transparent text-ink-muted hover:text-ink-text',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" className="flex items-center justify-between gap-3 py-2 pr-2 pl-4">
        <code className="min-w-0 font-mono text-[0.8125rem] leading-6 break-words sm:text-sm">
          {current.command.split(' ').map((word, index) => (
            // Each word stays whole, so a package name never breaks at its hyphen.
            <span key={index} className="whitespace-nowrap">
              {index > 0 ? ' ' : <span className="text-copper select-none">$ </span>}
              {word}
            </span>
          ))}
        </code>
        <CopyButton
          text={current.command}
          label={`${title} install command`}
          className="shrink-0 text-ink-muted hover:bg-white/10 hover:text-white"
        />
      </div>
    </div>
  );
}

/** Two install cards: the backend and the frontend are both needed, each in its own project. */
export function InstallSwitcher() {
  return (
    <div className="flex w-full max-w-lg flex-col gap-3">
      {cards.map((card) => (
        <InstallCard key={card.side} {...card} />
      ))}
    </div>
  );
}
