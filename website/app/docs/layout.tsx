import type { ReactNode } from 'react';
import { DocsPager } from '@/components/docs-pager';
import { DocsSidebar } from '@/components/docs-sidebar';

/** Docs shell: sidebar, article column and previous/next links. */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto grid max-w-7xl gap-10 px-5 sm:px-8 md:grid-cols-[15rem_minmax(0,1fr)] lg:gap-16">
      <DocsSidebar />
      <main id="main" className="min-w-0 py-10 md:py-14">
        <article className="docs-prose prose prose-img:mx-auto prose-img:max-h-72 max-w-[72ch] prose-neutral dark:prose-invert">
          {children}
        </article>
        <DocsPager />
      </main>
    </div>
  );
}
