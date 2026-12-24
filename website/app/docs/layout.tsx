import type { ReactNode } from 'react';
import { DocsPager } from '@/components/docs-pager';
import { DocsSidebar } from '@/components/docs-sidebar';

/** Docs shell: sidebar, article with its own contents list, and previous/next links. */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="page grid md:grid-cols-[15.5rem_minmax(0,1fr)] md:gap-10 lg:gap-14">
      <DocsSidebar />
      <main id="main" className="relative min-w-0 max-w-[42rem] py-8 md:py-12">
        <article className="docs-prose prose max-w-none">{children}</article>
        <DocsPager />
      </main>
    </div>
  );
}
