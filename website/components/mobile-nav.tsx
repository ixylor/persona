'use client';

import { Menu } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { DocsNavList } from '@/components/docs-sidebar';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { mainNav, site } from '@/lib/site';

/** Menu button and slide-in navigation for small screens: the site links, then every docs page. */
export function MobileNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const close = () => {
    setOpen(false);
  };
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        className="inline-flex h-11 items-center gap-2 rounded-full bg-white px-4 text-[0.9375rem] font-bold text-ink md:hidden"
        aria-label="Open menu"
      >
        <Menu className="size-4" aria-hidden="true" />
        Menu
      </SheetTrigger>
      <SheetContent
        side="right"
        className="gap-0 overflow-y-auto overscroll-contain p-6 text-base data-[side=right]:w-[min(22rem,88vw)]"
      >
        <SheetTitle className="font-display text-2xl font-black tracking-tight">Menu</SheetTitle>
        <nav aria-label="Main" className="mt-4">
          <ul>
            {mainNav.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  onClick={close}
                  className="flex min-h-11 items-center text-lg font-semibold"
                >
                  {link.title}
                </Link>
              </li>
            ))}
            <li>
              <a
                href={site.github}
                target="_blank"
                rel="noreferrer"
                className="flex min-h-11 items-center text-lg font-semibold"
              >
                GitHub
              </a>
            </li>
          </ul>
        </nav>
        <nav aria-label="Docs" className="mt-4 border-t-2 border-foreground pt-6">
          <DocsNavList pathname={pathname} onNavigate={close} roomy />
        </nav>
      </SheetContent>
    </Sheet>
  );
}
