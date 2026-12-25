import Link from 'next/link';
import { BrandIcon } from '@/components/brand-icon';
import { Logo } from '@/components/logo';
import { MobileNav } from '@/components/mobile-nav';
import { mainNav, site } from '@/lib/site';

/** Sticky top bar shared by every page. */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-50 border-b bg-background">
      <div className="page flex h-16 items-center gap-4 lg:gap-8">
        <Link href="/" aria-label={`${site.name} home`} className="rounded-md">
          <Logo />
        </Link>
        <nav aria-label="Main" className="hidden md:block">
          <ul className="flex items-center text-[0.9375rem] font-medium whitespace-nowrap lg:gap-1">
            {mainNav.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="rounded-full px-3.5 py-2 transition-colors hover:bg-accent"
                >
                  {link.title}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <a
            href={site.releases}
            target="_blank"
            rel="noreferrer"
            className="rounded-full px-3 py-2 text-[0.9375rem] font-medium transition-colors hover:bg-accent max-lg:hidden"
          >
            <span className="sr-only">Release </span>v{site.version}
          </a>
          <a
            href={site.github}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-11 items-center gap-2 rounded-full px-4 text-[0.9375rem] font-medium transition-colors hover:bg-accent max-sm:hidden"
          >
            <BrandIcon name="github" size={20} />
            GitHub
          </a>
          <MobileNav />
        </div>
      </div>
    </header>
  );
}
