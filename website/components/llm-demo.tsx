'use client';

import { siClaude, siGooglegemini } from 'simple-icons';
import { useState } from 'react';
import { ChoiceRow } from '@/components/choice-row';
import { OPENAI_PATH } from '@/components/logos';
import { cn } from '@/lib/utils';

const llms = [
  { name: 'Claude', path: siClaude.path },
  { name: 'Azure OpenAI', path: OPENAI_PATH },
  { name: 'Gemini', path: siGooglegemini.path },
  { name: 'Your own function', path: 'M8 3 2 12l6 9h3L5 12l6-9zm8 0h-3l6 9-6 9h3l6-9z' },
] as const;

type Part = 'first' | 'failed' | 'next' | 'ready';

interface Scenario {
  /** What goes wrong with the first LLM. */
  title: string;
  /** What each LLM does, in order. LLMs that are left out are ready but not asked. */
  parts: readonly { part: Part; status: string }[];
  /** What the avatar says before and after the change of LLM. */
  spoken: string;
  added?: string;
  happened: string;
  nextTurn: string;
}

const reply = 'Good opening. Now tell me who feels that problem the most.';
const answers = { part: 'next', status: 'answers' } as const;
const error = { part: 'failed', status: 'error' } as const;

const scenarios: readonly Scenario[] = [
  {
    title: 'Nothing',
    parts: [{ part: 'first', status: 'answers' }],
    spoken: reply,
    happened: 'Claude answers. The others are not asked.',
    nextTurn: 'Claude again.',
  },
  {
    title: 'It returns an error',
    parts: [error, answers],
    spoken: reply,
    happened:
      'A server error, a rate limit or a wrong key. Azure OpenAI is asked at once, because somebody is waiting.',
    nextTurn: 'Claude is tried first again. After three failures in a row it is skipped for 30 s.',
  },
  {
    title: 'It doesn’t answer',
    parts: [{ part: 'failed', status: '6 s, no text' }, answers],
    spoken: reply,
    happened: 'Nothing came within 6 seconds, so Azure OpenAI writes the reply.',
    nextTurn: 'Claude is tried first again.',
  },
  {
    title: 'It refuses',
    parts: [{ part: 'failed', status: 'refused' }, answers],
    spoken: reply,
    happened:
      'The refusal is usually caught before the avatar speaks it. A content filter is handled the same way.',
    nextTurn: 'Azure OpenAI stays for this call, because Claude would likely refuse again.',
  },
  {
    title: 'It stops mid-sentence',
    parts: [
      { part: 'failed', status: 'cut off' },
      { part: 'next', status: 'carries on' },
    ],
    spoken: 'Good opening. Now tell me ',
    added: 'who feels that problem the most.',
    happened:
      'The avatar had already begun. Azure OpenAI is told what was said and carries on from there.',
    nextTurn: 'Claude is tried first again.',
  },
  {
    title: 'They all fail',
    parts: [error, error, error, error],
    spoken: '',
    added: 'Sorry, I can’t answer that right now.',
    happened:
      'The avatar says your last line instead of going quiet. You choose the words, or silence.',
    nextTurn: 'The order starts from the top.',
  },
];

const look: Record<Part, { row: string; name: string; status: string }> = {
  first: { row: '', name: 'font-bold', status: 'font-semibold text-live' },
  failed: {
    row: 'text-muted-foreground',
    name: 'line-through decoration-1',
    status: 'text-trouble',
  },
  next: { row: '', name: 'font-bold', status: 'font-semibold text-live' },
  ready: { row: 'text-muted-foreground', name: '', status: '' },
};

/** Break the first LLM and see which one answers, what the avatar says and what happens next. */
export function LlmDemo() {
  const [active, setActive] = useState(3);
  const scenario = scenarios[active];
  return (
    <div>
      <ChoiceRow
        label="What goes wrong with the first LLM"
        options={scenarios.map((item) => item.title)}
        active={active}
        onChoose={setActive}
      />
      <div className="mt-8 grid gap-x-18 gap-y-10 lg:grid-cols-[1.1fr_1fr]">
        <ol className="content-start border-t" aria-label="LLMs in the order they are asked">
          {llms.map((llm, i) => {
            const { part, status } = scenario.parts[i] ?? { part: 'ready', status: 'ready' };
            return (
              <li
                key={llm.name}
                className={cn(
                  'flex min-h-17 items-center gap-4 border-b transition-colors duration-300',
                  look[part].row,
                )}
              >
                <svg
                  viewBox="0 0 24 24"
                  className="size-5 shrink-0"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d={llm.path} />
                </svg>
                <span className={cn('text-lg leading-tight', look[part].name)}>{llm.name}</span>
                <span
                  className={cn(
                    'ml-auto flex shrink-0 items-center gap-2 text-[0.9375rem]',
                    look[part].status,
                  )}
                >
                  {part === 'first' || part === 'next' ? (
                    <span className="size-2 rounded-full bg-current" aria-hidden="true" />
                  ) : null}
                  {status}
                </span>
              </li>
            );
          })}
        </ol>
        <div aria-live="polite">
          <p className="text-muted-foreground">The avatar says</p>
          <p className="mt-1 min-h-[3.9em] font-display text-[clamp(1.35rem,1rem+1.3vw,1.8rem)] leading-[1.3] font-semibold tracking-tight">
            {scenario.spoken}
            {scenario.added ? <span className="text-live">{scenario.added}</span> : null}
          </p>
          <dl className="mt-6 space-y-4">
            <div>
              <dt className="font-semibold">What happened</dt>
              <dd className="text-muted-foreground">{scenario.happened}</dd>
            </div>
            <div>
              <dt className="font-semibold">On the next turn</dt>
              <dd className="text-muted-foreground">{scenario.nextTurn}</dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  );
}
