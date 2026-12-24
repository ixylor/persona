'use client';

import { ChevronDown } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';

interface Heading {
  id: string;
  title: string;
  level: 2 | 3;
}

/**
 * "On this page" list. `lib/rehype-docs.mjs` puts it under each h1 with the page's own headings:
 * a fold-out on small screens, a sticky column beside the article on wide ones.
 */
export function DocsToc({
  items,
}: {
  /** Headings as JSON, written at build time. */ items: string;
}) {
  const headings = useMemo(() => JSON.parse(items) as Heading[], [items]);
  const [active, setActive] = useState<string | undefined>(undefined);

  useEffect(() => {
    const update = () => {
      let current: string | undefined;
      for (const { id } of headings) {
        const top = document.getElementById(id)?.getBoundingClientRect().top;
        if (top !== undefined && top < 140) current = id;
      }
      setActive(current);
    };
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onScroll);
    };
  }, [headings]);

  const list = (roomy: boolean) => (
    <ul className="not-prose">
      {headings.map((heading) => (
        <li key={heading.id}>
          <a
            href={`#${heading.id}`}
            aria-current={!roomy && active === heading.id ? 'location' : undefined}
            className={cn(
              'block transition-colors hover:text-foreground',
              roomy ? 'py-2 text-base leading-snug' : 'py-1 text-[0.875rem] leading-snug',
              heading.level === 3 && 'pl-4',
              !roomy && active === heading.id
                ? 'font-bold text-foreground'
                : 'text-muted-foreground',
            )}
          >
            {heading.title}
          </a>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <details className="group not-prose my-6 rounded-lg bg-muted xl:hidden">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between px-4 font-bold [&::-webkit-details-marker]:hidden">
          On this page
          <ChevronDown
            className="size-5 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <nav aria-label="On this page" className="px-4 pb-3">
          {list(true)}
        </nav>
      </details>
      <div className="absolute inset-y-0 left-full ml-12 hidden w-44 xl:block">
        <nav
          aria-label="On this page"
          className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain py-14"
        >
          <p className="mb-2 font-display text-[0.9375rem] font-extrabold">On this page</p>
          {list(false)}
        </nav>
      </div>
    </>
  );
}
