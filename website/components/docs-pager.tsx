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
    <div className="mt-16 max-w-[72ch] border-t pt-8">
      <nav aria-label="Previous and next page" className="grid gap-4 sm:grid-cols-2">
        {prev ? (
          <Link
            href={prev.href}
            className="group rounded-xl border p-4 transition-colors hover:border-copper"
          >
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ArrowLeft className="size-3.5" aria-hidden="true" /> Previous
            </span>
            <span className="mt-1 block font-display font-bold">{prev.title}</span>
          </Link>
        ) : (
          <span />
        )}
        {next ? (
          <Link
            href={next.href}
            className="group rounded-xl border p-4 text-right transition-colors hover:border-copper"
          >
            <span className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground">
              Next <ArrowRight className="size-3.5" aria-hidden="true" />
            </span>
            <span className="mt-1 block font-display font-bold">{next.title}</span>
          </Link>
        ) : null}
      </nav>
      <a
        href={`${site.github}/edit/main/website/app/docs/${slug}page.mdx`}
        target="_blank"
        rel="noreferrer"
        className="mt-6 inline-block text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      >
        Edit this page on GitHub
      </a>
    </div>
  );
}
