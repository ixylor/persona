/** Links and facts used across the site. */
export const site = {
  name: 'Ixylor Persona',
  description:
    'Real-time talking-avatar conversations on Anam and Tavus, driven by your own LLM, with failover between providers.',
  url: 'https://ixylor-persona.vercel.app',
  github: 'https://github.com/ixylor/persona',
  releases: 'https://github.com/ixylor/persona/releases',
  issues: 'https://github.com/ixylor/persona/issues',
  pypi: 'https://pypi.org/project/ixylor-persona/',
  npmClient: 'https://www.npmjs.com/package/@ixylor/persona',
  npmServer: 'https://www.npmjs.com/package/@ixylor/persona-server',
  npmReact: 'https://www.npmjs.com/package/@ixylor/persona-react',
  author: 'Vikas Patel',
  version: '0.4.6',
} as const;

/** Links in the top bar and the mobile menu. */
export const mainNav = [
  { href: '/docs', title: 'Docs' },
  { href: '/docs/quick-start', title: 'Quick start' },
  { href: '/#people', title: 'People' },
  { href: '/#llm', title: 'LLMs' },
  { href: '/#features', title: 'Features' },
] as const;

/** One page in the docs sidebar. */
export interface DocLink {
  /** Path under the site root. */
  href: string;
  /** Sidebar label. */
  title: string;
}

/** One sidebar group. */
export interface DocGroup {
  /** Group heading. */
  title: string;
  /** Pages in reading order. */
  items: DocLink[];
}

/** The docs sidebar, in reading order. Prev/next links follow this order. */
export const docsNav: DocGroup[] = [
  {
    title: 'Start here',
    items: [
      { href: '/docs', title: 'Introduction' },
      { href: '/docs/local-mode', title: 'Try it without keys' },
      { href: '/docs/quick-start', title: 'Quick start' },
      { href: '/docs/how-it-works', title: 'How it works' },
    ],
  },
  {
    title: 'Backend · Your server',
    items: [
      { href: '/docs/server', title: 'PersonaServer' },
      { href: '/docs/nodejs', title: 'Node.js server' },
      { href: '/docs/personas', title: 'Personas' },
      { href: '/docs/runtime-personas', title: 'Runtime personas' },
      { href: '/docs/brain', title: 'Your brain' },
      { href: '/docs/llm-fallback', title: 'Built-in LLMs and fallback' },
      { href: '/docs/provider-setup', title: 'Provider setup' },
      { href: '/docs/hooks-and-transcripts', title: 'Hooks and transcripts' },
      { href: '/docs/saving-conversations', title: 'Save and continue conversations' },
    ],
  },
  {
    title: 'Frontend · Browser',
    items: [
      { href: '/docs/react', title: 'React room and hooks' },
      { href: '/docs/browser-client', title: 'Browser client' },
      { href: '/docs/push-to-talk', title: 'Push to talk' },
    ],
  },
  {
    title: 'Running it',
    items: [
      { href: '/docs/failover', title: 'Failover' },
      { href: '/docs/cost-safety', title: 'Cost safety' },
      { href: '/docs/cli', title: 'CLI' },
      { href: '/docs/security', title: 'Security' },
      { href: '/docs/deployment', title: 'Deployment' },
      { href: '/docs/several-servers', title: 'Several servers' },
      { href: '/docs/troubleshooting', title: 'Troubleshooting' },
    ],
  },
];

/** All doc pages in order. */
export const docsOrder: DocLink[] = docsNav.flatMap((group) => group.items);
