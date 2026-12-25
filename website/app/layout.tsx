import type { Metadata, Viewport } from 'next';
import { Red_Hat_Display, Red_Hat_Mono, Red_Hat_Text } from 'next/font/google';
import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site-footer';
import { SiteHeader } from '@/components/site-header';
import { languageScript } from '@/lib/server-language';
import { site } from '@/lib/site';
import { cn } from '@/lib/utils';
import './globals.css';

const display = Red_Hat_Display({ subsets: ['latin'], variable: '--font-red-hat-display' });
const text = Red_Hat_Text({ subsets: ['latin'], variable: '--font-red-hat-text' });
const mono = Red_Hat_Mono({ subsets: ['latin'], variable: '--font-red-hat-mono' });

export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: {
    default: `${site.name}: talking avatars that keep the call going`,
    template: `%s · ${site.name}`,
  },
  description: site.description,
  openGraph: { title: site.name, description: site.description, type: 'website' },
  twitter: { card: 'summary_large_image', title: site.name, description: site.description },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#111214' },
  ],
};

/** Root layout: fonts, header, footer. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={cn(display.variable, text.variable, mono.variable)}
      suppressHydrationWarning // the script below may set data-server before React starts
    >
      <body className="min-h-dvh">
        <script dangerouslySetInnerHTML={{ __html: languageScript }} />
        <a
          href="#main"
          className="sr-only z-[60] rounded-md bg-foreground px-4 py-2 font-semibold text-background focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        >
          Skip to content
        </a>
        <SiteHeader />
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
