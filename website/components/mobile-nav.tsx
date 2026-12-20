'use client';

import { Menu } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { docsNav } from '@/lib/site';

/** Menu button and slide-in docs navigation for small screens. */
export function MobileNav() {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        className="inline-flex size-9 items-center justify-center rounded-lg border md:hidden"
        aria-label="Open menu"
      >
        <Menu className="size-4" aria-hidden="true" />
      </SheetTrigger>
      <SheetContent side="left" className="overflow-y-auto p-6">
        <SheetTitle className="font-display text-lg font-bold">Docs</SheetTitle>
        <nav aria-label="Docs">
          {docsNav.map((group) => (
            <div key={group.title} className="mt-5">
              <p className="text-sm font-semibold">{group.title}</p>
              <ul className="mt-2 space-y-1 border-l">
                {group.items.map((item) => (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={() => {
                        setOpen(false);
                      }}
                      className="-ml-px block border-l border-transparent py-1 pl-3 text-sm text-muted-foreground hover:border-foreground hover:text-foreground"
                    >
                      {item.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </SheetContent>
    </Sheet>
  );
}
