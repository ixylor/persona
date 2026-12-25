'use client';

import { useState } from 'react';
import { ChoiceRow } from '@/components/choice-row';

const providers = {
  Anam: '/video/anam-poster.jpg',
  Tavus: '/video/tavus-poster.jpg',
} as const;

type Provider = keyof typeof providers;

const people: readonly {
  name: string;
  order: readonly [Provider, Provider];
  greeting: string;
  instructions: string;
  llms: string;
}[] = [
  {
    name: 'Sales coach',
    order: ['Anam', 'Tavus'],
    greeting: 'Hi! What would you like to practise?',
    instructions: 'Calm, asks one question at a time',
    llms: 'Claude, then Azure OpenAI',
  },
  {
    name: 'Interviewer',
    order: ['Tavus', 'Anam'],
    greeting: 'Welcome. Tell me about your last project.',
    instructions: 'Friendly, asks for examples',
    llms: 'Gemini, then your own function',
  },
];

/** Choose who is on the call, or keep the person and change the provider while the call runs. */
export function PersonSwitch() {
  const [active, setActive] = useState(0);
  const [switched, setSwitched] = useState(false);
  const person = people[active];
  const provider = person.order[switched ? 1 : 0];
  const details = [
    ['Provider', provider],
    ['Instructions', person.instructions],
    ['LLMs', person.llms],
  ] as const;
  return (
    <div>
      <ChoiceRow
        label="Person on the call"
        options={people.map((item) => item.name)}
        active={active}
        onChoose={(index) => {
          setActive(index);
          setSwitched(false);
        }}
      />
      <div className="mt-8 grid items-center gap-x-18 gap-y-8 lg:grid-cols-2">
        <div>
          <img
            src={providers[provider]}
            alt={`The ${person.name.toLowerCase()} on ${provider}`}
            className="aspect-[16/11] w-full rounded-2xl object-cover object-bottom"
          />
          <p className="mt-3 min-h-[3.2em] text-muted-foreground" aria-live="polite">
            {switched
              ? 'New face, same call. The conversation, the time limit and the LLMs carry on.'
              : 'Another person starts a new call. Another provider does not.'}
          </p>
        </div>
        <div>
          <p className="font-display text-[clamp(1.35rem,1rem+1.3vw,1.8rem)] leading-[1.3] font-semibold tracking-tight">
            “{person.greeting}”
          </p>
          <dl className="mt-6 border-t">
            {details.map(([term, value]) => (
              <div key={term} className="grid grid-cols-[7rem_1fr] gap-4 border-b py-3">
                <dt className="text-muted-foreground">{term}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <button
            type="button"
            aria-pressed={switched}
            onClick={() => {
              setSwitched(!switched);
            }}
            className="btn btn-line mt-6 bg-background"
          >
            Switch provider during the call
          </button>
        </div>
      </div>
    </div>
  );
}
