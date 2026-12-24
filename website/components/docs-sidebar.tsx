'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { docsNav } from '@/lib/site';
import { cn } from '@/lib/utils';

/** Props for {@link DocsNavList}. */
export interface DocsNavListProps {
  /** Path of the page being read. */
  pathname: string;
  /** Called when a link is followed, so a menu can close. */
  onNavigate?: () => void;
  /** Taller rows for touch. */
  roomy?: boolean;
}

/** Every docs page by group, with the current one marked. Shared by the sidebar and the menu. */
export function DocsNavList({ pathname, onNavigate, roomy = false }: DocsNavListProps) {
  return docsNav.map((group) => (
    <div key={group.title} className="mb-7">
      <p className="font-display text-[0.9375rem] font-extrabold">{group.title}</p>
      <ul className="mt-1.5">
        {group.items.map((item) => {
          const current = pathname === item.href;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                onClick={onNavigate}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  '-mx-3 flex items-center rounded-md px-3 transition-colors',
                  roomy ? 'min-h-11 text-base' : 'py-1 text-[0.9375rem] leading-snug',
                  current
                    ? 'bg-pink font-bold text-ink'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                {item.title}
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  ));
}

/** Sticky docs navigation for medium screens and up; marks the current page. */
export function DocsSidebar() {
  const pathname = usePathname();
  const nav = useRef<HTMLElement>(null);

  // The list is longer than most screens: bring the current page into view inside it.
  useEffect(() => {
    const list = nav.current;
    const link = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !link) return;
    const { top, bottom } = link.getBoundingClientRect();
    const frame = list.getBoundingClientRect();
    if (top < frame.top || bottom > frame.bottom) {
      list.scrollTop += top - frame.top - list.clientHeight / 2;
    }
  }, [pathname]);

  return (
    <aside className="hidden md:block">
      <nav
        ref={nav}
        aria-label="Docs"
        className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain py-10 pr-4 pl-3"
      >
        <DocsNavList pathname={pathname} />
      </nav>
    </aside>
  );
}
