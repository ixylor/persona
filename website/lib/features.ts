/** One feature in the full list on the landing page. */
export interface Feature {
  /** What it does, in a few words. */
  title: string;
  /** Guide page and heading that explain it. */
  href: string;
  /** Came with the current release. */
  isNew?: boolean;
}

/** Every feature, grouped. Each one links to its guide. */
export const featureGroups: readonly { title: string; items: readonly Feature[] }[] = [
  {
    title: 'LLMs',
    items: [
      { title: 'Azure OpenAI, Claude and Gemini', href: '/docs/llm-fallback' },
      { title: 'Any LLM or agent, as a function', href: '/docs/brain#write-an-async-generator' },
      {
        title: 'The LLM your provider hosts',
        href: '/docs/provider-setup#b-the-providers-own-llm',
      },
      {
        title: 'Fallback on errors, timeouts and refusals',
        href: '/docs/llm-fallback#what-counts-as-a-failure',
      },
      { title: 'An order of LLMs per persona', href: '/docs/llm-fallback#per-persona' },
      {
        title: 'Tools and search inside your function',
        href: '/docs/brain#websocket-upstreams-and-tools',
      },
    ],
  },
  {
    title: 'Avatars',
    items: [
      { title: 'Anam and Tavus behind one API', href: '/docs/how-it-works' },
      {
        title: 'How the avatar acts, with Cara 4',
        href: '/docs/personas#how-the-avatar-acts',
        isNew: true,
      },
      { title: 'One voice on both providers', href: '/docs/personas#keep-the-voice-consistent' },
      { title: 'Camera for Tavus avatars that see', href: '/docs/browser-client#camera' },
      { title: 'A different person for each call', href: '/docs/runtime-personas' },
      { title: 'Personas from code, a database or files', href: '/docs/personas' },
    ],
  },
  {
    title: 'Talking',
    items: [
      { title: 'Hands-free or push to talk', href: '/docs/push-to-talk' },
      { title: 'Interrupt the avatar', href: '/docs/browser-client#session-controls-and-devices' },
      {
        title: 'Give the avatar exact words',
        href: '/docs/browser-client#have-the-avatar-say-something',
        isNew: true,
      },
      { title: 'One language for the whole call', href: '/docs/personas#language' },
    ],
  },
  {
    title: 'Keeping the call',
    items: [
      { title: 'Move to the next provider', href: '/docs/failover#triggers-and-limits' },
      {
        title: 'Rejoin after a lost connection',
        href: '/docs/failover#when-the-connection-drops',
        isNew: true,
      },
      {
        title: 'Reopen a microphone lost in sleep',
        href: '/docs/troubleshooting#microphone-camera-or-speaker-problems',
        isNew: true,
      },
      { title: 'Switch provider by hand', href: '/docs/failover#triggers-and-limits' },
    ],
  },
  {
    title: 'Events and history',
    items: [
      { title: 'Every finished turn, for your database', href: '/docs/saving-conversations' },
      {
        title: 'Events for network, silence and time',
        href: '/docs/hooks-and-transcripts#receive-lifecycle-events',
        isNew: true,
      },
      {
        title: 'Continue from an earlier conversation',
        href: '/docs/saving-conversations#save-turns-and-carry-them-into-the-next-call',
      },
      { title: 'Checked Tavus webhooks', href: '/docs/hooks-and-transcripts#tavus-webhooks' },
    ],
  },
  {
    title: 'Cost',
    items: [
      { title: 'A time limit on every call', href: '/docs/cost-safety#limits-and-cleanup' },
      {
        title: 'A limit on open calls, and per user',
        href: '/docs/cost-safety#limits-and-cleanup',
      },
      { title: 'End quiet calls', href: '/docs/cost-safety#end-quiet-calls', isNew: true },
      {
        title: 'See and end calls from your server',
        href: '/docs/server#see-and-end-running-calls',
      },
      {
        title: 'Clean-up of calls left behind',
        href: '/docs/cost-safety#ownership-on-shared-accounts',
      },
    ],
  },
  {
    title: 'The room',
    items: [
      { title: 'A finished React room', href: '/docs/react#personaroom' },
      { title: 'Hooks for your own design', href: '/docs/react#exported-hooks' },
      { title: 'A browser client without React', href: '/docs/browser-client' },
      {
        title: 'Your colours, words and keyboard use',
        href: '/docs/react#theme-and-accessibility',
      },
      {
        title: 'Notices for a weak connection',
        href: '/docs/browser-client#network-problems',
        isNew: true,
      },
    ],
  },
  {
    title: 'Security',
    items: [
      { title: 'Your sign-in decides who can call', href: '/docs/security#authorise-paid-work' },
      { title: 'Provider keys stay on the server', href: '/docs/security#browser-credentials' },
      {
        title: 'No prompts or keys in the SDK’s logs',
        href: '/docs/security#keep-secrets-out-of-logs',
      },
    ],
  },
  {
    title: 'Building with it',
    items: [
      { title: 'A local mode without keys or cost', href: '/docs/local-mode' },
      {
        title: 'Tests without a provider',
        href: '/docs/local-mode#test-your-server-without-keys',
      },
      { title: 'One command to set up providers', href: '/docs/cli#set-up-providers' },
      { title: 'Commands to list and end calls', href: '/docs/cli#inspect-open-sessions' },
      { title: 'A server in Python or in Node.js', href: '/docs/nodejs', isNew: true },
      { title: 'Several servers, with Redis', href: '/docs/several-servers', isNew: true },
    ],
  },
];
