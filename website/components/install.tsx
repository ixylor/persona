'use client';

import { Fragment, useState } from 'react';
import { CopyButton } from '@/components/copy-button';
import { site } from '@/lib/site';
import { installs } from '@/lib/snippets';
import { cn } from '@/lib/utils';

type Side = (typeof installs)[number]['side'];

const sides: {
  side: Side;
  title: string;
  packages: { name: string; href: string; body: string }[];
}[] = [
  {
    side: 'backend',
    title: 'On your server',
    packages: [
      {
        name: 'ixylor-persona',
        href: site.pypi,
        body: 'Python with FastAPI: provider sessions, built-in LLMs, limits and a CLI.',
      },
      {
        name: '@ixylor/persona-server',
        href: site.npmServer,
        body: 'The same for Node.js: Express, Fastify, Next.js and others.',
      },
    ],
  },
  {
    side: 'frontend',
    title: 'In your web app',
    packages: [
      {
        name: '@ixylor/persona',
        href: site.npmClient,
        body: 'The call in the browser, with any framework.',
      },
      {
        name: '@ixylor/persona-react',
        href: site.npmReact,
        body: 'A ready React room, and hooks to build your own.',
      },
    ],
  },
];

/** The packages of one side, with its install command per package manager. */
function InstallSide({ side, title, packages }: (typeof sides)[number]) {
  const options = installs.filter((item) => item.side === side);
  const [active, setActive] = useState<string>(options[0].id);
  const current = options.find((item) => item.id === active) ?? options[0];
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-end justify-between gap-4">
        <h3 className="title-3">{title}</h3>
        <div role="group" aria-label={`Package manager, ${title.toLowerCase()}`} className="flex">
          {options.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === current.id}
              onClick={() => {
                setActive(item.id);
              }}
              className={cn(
                'min-h-10 rounded-full px-3.5 text-[0.9375rem] font-medium transition-colors',
                item.id === current.id
                  ? 'bg-fill text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-3 flex min-h-20 items-center justify-between gap-3 rounded-lg border py-3 pr-2 pl-5">
        <code className="min-w-0 font-mono text-[0.9375rem] leading-6">
          {current.command.split(' ').map((word, index) => (
            // Each word stays whole, so a package name never breaks at its hyphen.
            <Fragment key={index}>
              {index > 0 ? ' ' : null}
              <span className="whitespace-nowrap">{word}</span>
            </Fragment>
          ))}
        </code>
        <CopyButton text={current.command} label={`install command, ${title.toLowerCase()}`} />
      </div>
      <ul className="mt-4 space-y-2">
        {packages.map((item) => (
          <li key={item.name} className="text-muted-foreground">
            <a href={item.href} target="_blank" rel="noreferrer" className="text-link">
              {item.name}
            </a>
            <span className="block">{item.body}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Both sides are needed: one package for the server, and one or two for the browser. */
export function Install() {
  return (
    <div className="grid gap-x-14 gap-y-12 lg:grid-cols-2">
      {sides.map((item) => (
        <InstallSide key={item.side} {...item} />
      ))}
    </div>
  );
}
