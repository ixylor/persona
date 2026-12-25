'use client';

import { siClaudecode } from 'simple-icons';
import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { OPENAI_PATH } from '@/components/logos';
import { site } from '@/lib/site';

const prompt = `Read ${site.url}/llms.txt and set up Ixylor Persona in this project: the server SDK in the language of the backend (Python or Node.js) and a React room in the frontend.`;

const agents = [
  {
    id: 'claude',
    label: 'Claude Code',
    command: `claude "${prompt}"`,
    path: siClaudecode.path,
  },
  { id: 'codex', label: 'Codex', command: `codex "${prompt}"`, path: OPENAI_PATH },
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
    <div className="flex flex-wrap items-center gap-x-6 gap-y-4 border-t pt-8">
      <p className="max-w-xl text-muted-foreground">
        Or let a coding agent set it up. Copy the command and run it in your project folder. It
        reads{' '}
        <a href="/llms.txt" className="text-link">
          llms.txt
        </a>
        .
      </p>
      <div className="flex flex-wrap gap-2 lg:ml-auto">
        {agents.map((agent) => (
          <button
            key={agent.id}
            type="button"
            title={agent.command}
            onClick={() => {
              void copy(agent.id, agent.command);
            }}
            className="btn btn-line min-h-11 px-5"
          >
            {copied === agent.id ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden="true">
                <path d={agent.path} />
              </svg>
            )}
            {copied === agent.id ? 'Copied' : `Copy for ${agent.label}`}
          </button>
        ))}
      </div>
      <p className="sr-only" aria-live="polite">
        {copied ? 'Setup command copied' : ''}
      </p>
    </div>
  );
}
