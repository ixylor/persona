'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BrandIcon } from '@/components/brand-icon';
import { docsNav, site } from '@/lib/site';
import { cn } from '@/lib/utils';

/** Sticky docs navigation for medium screens and up; marks the current page. */
export function DocsSidebar() {
  const pathname = usePathname();
  return (
    <aside className="hidden md:block">
      <nav
        aria-label="Docs"
        className="sticky top-16 max-h-[calc(100dvh-4rem)] overflow-y-auto py-10 pr-2"
      >
        {docsNav.map((group) => (
          <div key={group.title} className="mb-7">
            <p className="font-display text-sm font-bold">{group.title}</p>
            <ul className="mt-2 border-l">
              {group.items.map((item) => {
                const current = pathname === item.href;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={current ? 'page' : undefined}
                      className={cn(
                        '-ml-px block border-l-2 py-1.5 pl-3 text-sm transition-colors',
                        current
                          ? 'border-copper font-semibold text-foreground'
                          : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground',
                      )}
                    >
                      {item.title}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        <div className="space-y-2 border-t pt-5 text-sm">
          <a
            href={site.github}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-muted-foreground hover:text-foreground"
          >
            <BrandIcon name="github" size={15} /> GitHub
          </a>
          <a
            href={site.pypi}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-muted-foreground hover:text-foreground"
          >
            <BrandIcon name="pypi" size={15} /> PyPI
          </a>
          <a
            href={site.npmClient}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-muted-foreground hover:text-foreground"
          >
            <BrandIcon name="npm" size={15} /> npm
          </a>
        </div>
      </nav>
    </aside>
  );
}
