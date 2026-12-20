import Link from 'next/link';
import { BrandIcon } from '@/components/brand-icon';
import { Logo } from '@/components/logo';
import { site } from '@/lib/site';

const columns = [
  {
    title: 'Docs',
    links: [
      { href: '/docs/quick-start', label: 'Quick start' },
      { href: '/docs/how-it-works', label: 'How it works' },
      { href: '/docs/personas', label: 'Personas' },
      { href: '/docs/cost-safety', label: 'Cost safety' },
    ],
  },
  {
    title: 'Packages',
    links: [
      { href: site.pypi, label: 'ixylor-persona on PyPI' },
      { href: site.npmClient, label: '@ixylor/persona on npm' },
      { href: site.npmReact, label: '@ixylor/persona-react on npm' },
    ],
  },
  {
    title: 'Project',
    links: [
      { href: site.github, label: 'Source on GitHub' },
      { href: site.releases, label: 'Releases' },
      { href: site.issues, label: 'Report an issue' },
    ],
  },
];

/** Footer with links and the developer credit. */
export function SiteFooter() {
  return (
    <footer className="bg-ink text-ink-text">
      <div className="mx-auto grid max-w-7xl gap-12 px-5 py-16 sm:px-8 lg:grid-cols-[1.3fr_2fr]">
        <div>
          <Logo tone="dark" />
          <p className="mt-4 max-w-sm text-sm leading-6 text-ink-muted">{site.description}</p>
          <p className="mt-6 text-sm text-ink-muted">
            Designed and built by{' '}
            <a
              href={site.github}
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-skin underline-offset-4 hover:underline"
            >
              {site.author}
            </a>
            . Open source under the MIT licence.
          </p>
        </div>
        <div className="grid gap-8 sm:grid-cols-3">
          {columns.map((column) => (
            <div key={column.title}>
              <p className="font-display font-bold">{column.title}</p>
              <ul className="mt-3 space-y-2 text-sm">
                {column.links.map((link) => (
                  <li key={link.href}>
                    {link.href.startsWith('/') ? (
                      <Link href={link.href} className="text-ink-muted hover:text-white">
                        {link.label}
                      </Link>
                    ) : (
                      <a
                        href={link.href}
                        target="_blank"
                        rel="noreferrer"
                        className="text-ink-muted hover:text-white"
                      >
                        {link.label}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
      <div className="border-t border-ink-line">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-5 py-5 text-xs text-ink-muted sm:px-8">
          <span>
            © {new Date().getFullYear()} {site.author}
          </span>
          <a
            href={site.github}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 hover:text-white"
          >
            <BrandIcon name="github" size={14} />
            ixylor/persona
          </a>
        </div>
      </div>
    </footer>
  );
}
