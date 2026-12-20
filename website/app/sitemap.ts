import type { MetadataRoute } from 'next';
import { docsOrder, site } from '@/lib/site';

/** Sitemap of the landing page and every guide page. */
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: site.url, changeFrequency: 'weekly', priority: 1 },
    ...docsOrder.map((doc) => ({
      url: `${site.url}${doc.href}`,
      changeFrequency: 'weekly' as const,
      priority: doc.href === '/docs' ? 0.9 : 0.7,
    })),
  ];
}
