import { join } from 'node:path';
import createMDX from '@next/mdx';
import type { NextConfig } from 'next';
import { codeThemes } from './lib/code-themes';

const config: NextConfig = {
  pageExtensions: ['ts', 'tsx', 'md', 'mdx'],
  // Lets phones and other machines on the local network load the dev server.
  allowedDevOrigins: ['192.168.*.*'],
};

// Plugins are given by name or path so the config stays serialisable for Turbopack.
const withMDX = createMDX({
  options: {
    remarkPlugins: [['remark-gfm']],
    rehypePlugins: [
      ['rehype-slug'],
      [join(process.cwd(), 'lib', 'rehype-docs.mjs')],
      [
        'rehype-pretty-code',
        {
          theme: codeThemes,
          keepBackground: false,
          defaultLang: 'plaintext',
        },
      ],
    ],
  },
});

export default withMDX(config);
