import createMDX from '@next/mdx';
import type { NextConfig } from 'next';

const config: NextConfig = {
  pageExtensions: ['ts', 'tsx', 'md', 'mdx'],
  // Lets phones and other machines on the local network load the dev server.
  allowedDevOrigins: ['192.168.*.*'],
};

// Plugins are given by name so the config stays serialisable for Turbopack.
const withMDX = createMDX({
  options: {
    remarkPlugins: [['remark-gfm']],
    rehypePlugins: [
      ['rehype-slug'],
      [
        'rehype-pretty-code',
        {
          theme: { light: 'vitesse-light', dark: 'vitesse-dark' },
          keepBackground: false,
          defaultLang: 'plaintext',
        },
      ],
    ],
  },
});

export default withMDX(config);
