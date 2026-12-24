'use client';

import { ArrowLeft, ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { docsOrder, site } from '@/lib/site';

/** Previous / next links in sidebar order, plus an "edit on GitHub" link. */
export function DocsPager() {
  const pathname = usePathname();
  const index = docsOrder.findIndex((doc) => doc.href === pathname);
  const prev = index > 0 ? docsOrder[index - 1] : undefined;
  const next = index >= 0 ? docsOrder[index + 1] : undefined;
  const slug = pathname === '/docs' ? '' : pathname.replace('/docs/', '') + '/';
  return (
    <div className="mt-20">
      <nav aria-label="Previous and next page" className="flex flex-col gap-3 sm:flex-row-reverse">
        {next ? (
          <Link
            href={next.href}
            className="field-cobalt flex flex-1 items-center justify-between gap-4 rounded-lg px-5 py-4 transition-colors hover:bg-cobalt-deep"
          >
            <span>
              <span className="block text-sm text-muted-foreground">Next</span>
              <span className="font-display text-xl font-extrabold">{next.title}</span>
            </span>
            <ArrowRight className="size-5 shrink-0" aria-hidden="true" />
          </Link>
        ) : null}
        {prev ? (
          <Link
            href={prev.href}
            className="flex flex-1 items-center gap-4 rounded-lg bg-muted px-5 py-4 transition-colors hover:bg-accent"
          >
            <ArrowLeft className="size-5 shrink-0" aria-hidden="true" />
            <span>
              <span className="block text-sm text-muted-foreground">Previous</span>
              <span className="font-display text-xl font-extrabold">{prev.title}</span>
            </span>
          </Link>
        ) : null}
      </nav>
      <a
        href={`${site.github}/edit/main/website/app/docs/${slug}page.mdx`}
        target="_blank"
        rel="noreferrer"
        className="mt-6 inline-flex min-h-11 items-center text-sm font-semibold text-muted-foreground underline underline-offset-4 hover:text-foreground"
      >
        Edit this page on GitHub
      </a>
    </div>
  );
}
