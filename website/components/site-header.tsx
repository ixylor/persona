import Link from 'next/link';
import { BrandIcon } from '@/components/brand-icon';
import { Logo } from '@/components/logo';
import { MobileNav } from '@/components/mobile-nav';
import { site } from '@/lib/site';

const links = [
  { href: '/docs', label: 'Docs' },
  { href: '/docs/quick-start', label: 'Quick start' },
  { href: '/#bundle', label: 'Providers' },
  { href: site.releases, label: 'Releases' },
];

/** Sticky top bar shared by every page. */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-50 border-b border-border/70 bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-6 px-5 sm:px-8">
        <Link href="/" aria-label={`${site.name} home`} className="rounded-md">
          <Logo />
        </Link>
        <nav aria-label="Main" className="hidden md:block">
          <ul className="flex items-center gap-1 text-sm font-medium">
            {links.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="rounded-md px-3 py-2 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <span className="hidden rounded-full border px-2.5 py-1 font-mono text-xs text-muted-foreground sm:inline">
            v{site.version}
          </span>
          <a
            href={site.github}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-9 items-center gap-2 rounded-lg bg-foreground px-3 text-sm font-semibold text-background transition-opacity hover:opacity-90"
          >
            <BrandIcon name="github" size={16} />
            <span className="max-sm:sr-only">GitHub</span>
          </a>
          <MobileNav />
        </div>
      </div>
    </header>
  );
}
