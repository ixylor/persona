import Link from 'next/link';
import { Logo } from '@/components/logo';
import { site } from '@/lib/site';

const columns = [
  {
    title: 'Docs',
    links: [
      { href: '/docs/local-mode', label: 'Try it without keys' },
      { href: '/docs/quick-start', label: 'Quick start' },
      { href: '/docs/how-it-works', label: 'How it works' },
      { href: '/docs/cost-safety', label: 'Cost safety' },
      { href: '/docs/troubleshooting', label: 'Troubleshooting' },
    ],
  },
  {
    title: 'Packages',
    links: [
      { href: site.pypi, label: 'ixylor-persona on PyPI' },
      { href: site.npmServer, label: '@ixylor/persona-server on npm' },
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

const linkClass =
  'inline-flex min-h-9 items-center text-muted-foreground underline-offset-4 hover:text-foreground hover:underline';

/** Footer with links and the developer credit. */
export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="page grid gap-12 py-14 lg:grid-cols-[1.2fr_2fr]">
        <div>
          <Logo />
          <p className="mt-5 max-w-sm text-muted-foreground">{site.description}</p>
          <p className="mt-5 text-muted-foreground">
            Built by{' '}
            <a href={site.github} target="_blank" rel="noreferrer" className="text-link">
              {site.author}
            </a>
            . Open source under the MIT licence.
          </p>
        </div>
        <div className="grid gap-8 sm:grid-cols-3">
          {columns.map((column) => (
            <nav key={column.title} aria-label={column.title}>
              <p className="font-display text-lg font-semibold">{column.title}</p>
              <ul className="mt-2">
                {column.links.map((link) => (
                  <li key={link.href}>
                    {link.href.startsWith('/') ? (
                      <Link href={link.href} className={linkClass}>
                        {link.label}
                      </Link>
                    ) : (
                      <a href={link.href} target="_blank" rel="noreferrer" className={linkClass}>
                        {link.label}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
      </div>
    </footer>
  );
}
