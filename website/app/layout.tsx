import type { Metadata } from 'next';
import { Bricolage_Grotesque, Inter_Tight, JetBrains_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site-footer';
import { SiteHeader } from '@/components/site-header';
import { TooltipProvider } from '@/components/ui/tooltip';
import { site } from '@/lib/site';
import { cn } from '@/lib/utils';
import './globals.css';

const bricolage = Bricolage_Grotesque({
  subsets: ['latin'],
  variable: '--font-bricolage',
  axes: ['opsz', 'wdth'],
});
const interTight = Inter_Tight({ subsets: ['latin'], variable: '--font-inter-tight' });
const jetbrains = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains' });

export const metadata: Metadata = {
  metadataBase: new URL('https://persona.ixylor.com'),
  title: {
    default: `${site.name}: talking avatars that keep the call going`,
    template: `%s · ${site.name}`,
  },
  description: site.description,
  openGraph: { title: site.name, description: site.description, type: 'website' },
  twitter: { card: 'summary_large_image', title: site.name, description: site.description },
};

/** Root layout: fonts, header, footer. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={cn(bricolage.variable, interTight.variable, jetbrains.variable)}>
      <body className="min-h-dvh">
        <a
          href="#main"
          className="sr-only z-[60] rounded-md bg-skin px-4 py-2 font-semibold text-ink focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        >
          Skip to content
        </a>
        <TooltipProvider>
          <SiteHeader />
          {children}
          <SiteFooter />
        </TooltipProvider>
      </body>
    </html>
  );
}
