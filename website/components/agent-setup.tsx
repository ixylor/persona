'use client';

import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { siClaudecode } from 'simple-icons';
import { OPENAI_PATH } from '@/components/logos';
import { site } from '@/lib/site';
import { cn } from '@/lib/utils';

const prompt = `Read ${site.url}/llms.txt and set up Ixylor Persona in this project: a FastAPI backend and a Next.js frontend.`;

const agents = [
  {
    id: 'claude',
    label: 'Claude Code',
    command: `claude "${prompt}"`,
    path: siClaudecode.path,
    color: `#${siClaudecode.hex}`,
  },
  {
    id: 'codex',
    label: 'Codex',
    command: `codex "${prompt}"`,
    path: OPENAI_PATH,
    color: undefined,
  },
] as const;

/** One-click buttons that copy a setup command for a coding agent pointed at llms.txt. */
export function AgentSetup() {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  async function copy(id: string, command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(id);
    } catch {
      setCopied(null);
      return;
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setCopied(null);
    }, 2000);
  }

  return (
    <div>
      <p className="text-sm text-ink-muted">
        Or let a coding agent do it: click to copy, then paste in your project folder.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {agents.map((agent) => (
          <button
            key={agent.id}
            type="button"
            title={agent.command}
            onClick={() => {
              void copy(agent.id, agent.command);
            }}
            className={cn(
              'inline-flex h-10 items-center gap-2 rounded-lg border border-ink-line px-4 text-sm font-semibold transition-colors hover:bg-ink-2',
              copied === agent.id && 'border-copper',
            )}
          >
            {copied === agent.id ? (
              <Check className="size-4 text-copper" aria-hidden="true" />
            ) : (
              <svg
                viewBox="0 0 24 24"
                className="size-4"
                fill={agent.color ?? 'currentColor'}
                aria-hidden="true"
              >
                <path d={agent.path} />
              </svg>
            )}
            {copied === agent.id ? 'Copied' : agent.label}
            <span className="sr-only"> setup command</span>
          </button>
        ))}
        <a
          href="/llms.txt"
          className="px-2 text-sm text-ink-muted underline underline-offset-4 hover:text-ink-text"
        >
          llms.txt
        </a>
      </div>
      <p className="sr-only" aria-live="polite">
        {copied ? 'Setup command copied' : ''}
      </p>
    </div>
  );
}
