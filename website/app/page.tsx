import {
  ArrowRight,
  BookOpen,
  Code2,
  Gauge,
  HeartPulse,
  KeyRound,
  Radar,
  RotateCcw,
  ShieldCheck,
  Shuffle,
  TimerOff,
} from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { AgentSetup } from '@/components/agent-setup';
import { BrandIcon, type BrandName } from '@/components/brand-icon';
import { BundleDiagram } from '@/components/bundle-diagram';
import { CodeBlock } from '@/components/code-block';
import { CodeTour } from '@/components/code-tour';
import { HeroCall } from '@/components/hero-call';
import { InstallSwitcher } from '@/components/install-switcher';
import { LlmLogos } from '@/components/logos';
import { site } from '@/lib/site';
import { brainSnippets } from '@/lib/snippets';

const steps = [
  {
    title: 'Your server opens the session',
    body: 'The browser asks your FastAPI route for a persona. Your server checks your authorize hook and budget, then starts a capped provider session with a key the browser never sees.',
  },
  {
    title: 'The browser joins the provider directly',
    body: 'Video, audio and the mic go straight over the provider’s WebRTC. Your server relays no media, so it stays small.',
  },
  {
    title: 'The provider asks your brain',
    body: 'Anam and Tavus both call one OpenAI-compatible endpoint on your server. Your own async generator, or the built-in Azure OpenAI, Claude and Gemini chain, streams tokens and the avatar speaks them.',
  },
  {
    title: 'A broken call moves on',
    body: 'A slow start, a stalled video or a provider error stops that session and starts the next provider in the same room.',
  },
  {
    title: 'Every session is stopped',
    body: 'End, failover, error or a closed tab: each path stops the provider session, and a watchdog catches the rest.',
  },
];

const safety = [
  {
    icon: TimerOff,
    title: 'Hard length cap',
    body: 'Every session carries a provider-side limit (900 s by default, 3600 s at most) that survives a server crash.',
  },
  {
    icon: HeartPulse,
    title: 'Heartbeat watchdog',
    body: 'The browser checks in every 10 s. Thirty seconds of silence and the server ends the session.',
  },
  {
    icon: Radar,
    title: 'Orphan sweeper',
    body: 'On startup and every five minutes, sessions a crashed server left behind are found and stopped.',
  },
  {
    icon: Gauge,
    title: 'Concurrency budget',
    body: 'max_concurrent_sessions caps what you can be billed for at once; extra starts get a 429.',
  },
  {
    icon: ShieldCheck,
    title: 'Only its own sessions',
    body: 'Two ownership marks must agree before anything is stopped, so shared provider accounts are safe.',
  },
  {
    icon: KeyRound,
    title: 'Keys stay on the server',
    body: 'The browser gets short-lived grants and a per-session token. Tavus webhooks are signature-checked.',
  },
];

const packages: {
  name: string;
  href: string;
  registry: string;
  icon: BrandName;
  side: 'Backend' | 'Frontend';
  body: string;
}[] = [
  {
    name: 'ixylor-persona',
    href: site.pypi,
    registry: 'PyPI',
    icon: 'pypi',
    side: 'Backend',
    body: 'FastAPI server SDK: personas, sessions, brain endpoint, built-in LLMs, failover, webhooks, CLI.',
  },
  {
    name: '@ixylor/persona',
    href: site.npmClient,
    registry: 'npm',
    icon: 'npm',
    side: 'Frontend',
    body: 'Framework-agnostic browser client: adapters, failover, devices, push to talk.',
  },
  {
    name: '@ixylor/persona-react',
    href: site.npmReact,
    registry: 'npm',
    icon: 'npm',
    side: 'Frontend',
    body: 'React hooks and the themable, accessible <PersonaRoom/>.',
  },
];

const llmFailures = [
  'Connection error or 5xx',
  'No first word in time',
  'Refusal',
  'Content filter',
];

const stack: { name: string; icon: BrandName }[] = [
  { name: 'Python', icon: 'python' },
  { name: 'FastAPI', icon: 'fastapi' },
  { name: 'React', icon: 'react' },
  { name: 'Next.js', icon: 'nextjs' },
  { name: 'Vercel', icon: 'vercel' },
];

/** Real session footage recorded through the SDK's example app. */
const heroVideos = {
  Anam: { src: '/video/anam.mp4', poster: '/video/anam-poster.jpg' },
  Tavus: { src: '/video/tavus.mp4', poster: '/video/tavus-poster.jpg' },
};

/** Landing page. */
export default function Home() {
  return (
    <main id="main">
      {/* Hero */}
      <section className="relative overflow-hidden bg-ink text-ink-text">
        <div
          className="pointer-events-none absolute -top-40 -right-40 size-[38rem] rounded-full bg-copper/15 blur-3xl"
          aria-hidden="true"
        />
        <div className="relative mx-auto grid max-w-7xl items-center gap-14 px-5 py-16 sm:px-8 lg:grid-cols-[1.05fr_1fr] lg:py-24">
          <div className="min-w-0">
            <a
              href={site.releases}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-full border border-ink-line px-3 py-1 text-xs text-ink-muted transition-colors hover:text-ink-text"
            >
              <span className="rounded-full bg-copper px-1.5 py-0.5 font-semibold text-ink-deep">
                v{site.version}
              </span>
              Built-in Azure OpenAI, Claude and Gemini with LLM fallback
            </a>
            <h1 className="mt-6 font-display text-[clamp(2.75rem,6.2vw,5.25rem)] leading-[0.95] font-extrabold tracking-[-0.045em] [font-stretch:92%]">
              Talking avatars that don’t drop the call.
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-8 text-ink-muted">
              Run real-time avatar conversations on Anam and Tavus with your LLM or theirs. When a
              provider fails, the call moves to the next one in the same room, transcript and all.
            </p>
            <p className="mt-8 max-w-lg text-sm leading-6 text-ink-muted">
              You run two apps: a <strong className="text-ink-text">FastAPI backend</strong> that
              keeps your keys and talks to the avatar provider and your LLM, and a{' '}
              <strong className="text-ink-text">Next.js or React frontend</strong> that shows the
              room. Install one package in each.
            </p>
            <div className="mt-4">
              <InstallSwitcher />
            </div>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link
                href="/docs/quick-start"
                className="inline-flex h-11 items-center gap-2 rounded-lg bg-skin px-5 font-semibold text-ink-deep transition-colors hover:bg-peach"
              >
                <BookOpen className="size-4" aria-hidden="true" />
                Read the quick start
              </Link>
              <a
                href={site.github}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-11 items-center gap-2 rounded-lg border border-ink-line px-5 font-semibold transition-colors hover:bg-ink-2"
              >
                <BrandIcon name="github" size={16} />
                Star on GitHub
              </a>
            </div>
            <div className="mt-3">
              <AgentSetup />
            </div>
          </div>
          <div className="flex min-w-0 justify-center lg:justify-end">
            <HeroCall videos={heroVideos} />
          </div>
        </div>
      </section>

      {/* Bundle */}
      <section id="bundle" className="mx-auto max-w-7xl px-5 py-20 sm:px-8 lg:py-28">
        <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr] lg:items-end">
          <h2 className="font-display text-[clamp(2rem,4vw,3.25rem)] leading-[1.02] font-extrabold tracking-[-0.035em]">
            Every avatar provider behind one session API.
          </h2>
          <p className="max-w-xl text-lg leading-8 text-muted-foreground">
            Anam and Tavus have different SDKs, transports, brain hooks and cleanup rules. Ixylor
            Persona wraps them into one server route and one React room. More providers plug into
            the same slots without changing your app.
          </p>
        </div>
        <div className="mt-14 rounded-2xl border bg-card p-4 sm:p-8">
          <BundleDiagram />
        </div>
      </section>

      {/* How a call works */}
      <section className="border-y bg-muted/50">
        <div className="mx-auto grid max-w-7xl gap-12 px-5 py-20 sm:px-8 lg:grid-cols-[0.8fr_1.2fr] lg:py-28">
          <div className="lg:sticky lg:top-28 lg:self-start">
            <h2 className="font-display text-[clamp(2rem,4vw,3.25rem)] leading-[1.02] font-extrabold tracking-[-0.035em]">
              How a call works
            </h2>
            <p className="mt-5 max-w-md text-lg leading-8 text-muted-foreground">
              Five steps from a click to a talking avatar, and back to zero open sessions.
            </p>
            <Image
              src="/illustrations/video-call.svg"
              alt=""
              width={800}
              height={619}
              className="mt-10 hidden w-full max-w-sm lg:block"
            />
            <Link
              href="/docs/how-it-works"
              className="mt-8 inline-flex items-center gap-1.5 font-semibold underline decoration-copper underline-offset-4"
            >
              The full walkthrough <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
          <ol className="space-y-4">
            {steps.map((step, i) => (
              <li key={step.title} className="flex gap-5 rounded-2xl border bg-card p-6">
                <span className="font-display text-4xl leading-none font-extrabold text-copper tabular-nums">
                  {i + 1}
                </span>
                <div>
                  <h3 className="font-display text-xl font-bold tracking-tight">{step.title}</h3>
                  <p className="mt-2 leading-7 text-muted-foreground">{step.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Code tour */}
      <section className="bg-ink text-ink-text">
        <div className="mx-auto grid max-w-7xl gap-12 px-5 py-20 sm:px-8 lg:grid-cols-[0.75fr_1.25fr] lg:py-28">
          <div>
            <h2 className="font-display text-[clamp(2rem,4vw,3.25rem)] leading-[1.02] font-extrabold tracking-[-0.035em]">
              The whole integration fits in four files.
            </h2>
            <p className="mt-5 text-lg leading-8 text-ink-muted">
              A brain, a persona, a server route and a React room. The SDK owns history, failover,
              push to talk and cleanup.
            </p>
            <ul className="mt-8 space-y-3 text-ink-muted">
              <li className="flex gap-3">
                <span className="text-copper">›</span> History lives on your server and survives
                failover.
              </li>
              <li className="flex gap-3">
                <span className="text-copper">›</span> Personas are JSON files, dicts or loaded from
                your database.
              </li>
              <li className="flex gap-3">
                <span className="text-copper">›</span> Real push to talk: the avatar waits until you
                let go.
              </li>
            </ul>
            <Link
              href="/docs/brain"
              className="mt-8 inline-flex items-center gap-1.5 font-semibold text-skin underline decoration-copper underline-offset-4"
            >
              Write your brain <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
          <div className="min-w-0">
            <CodeTour />
          </div>
        </div>
      </section>

      {/* Brain: custom or built-in */}
      <section id="brain" className="mx-auto max-w-7xl px-5 py-20 sm:px-8 lg:py-28">
        <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr] lg:items-end">
          <h2 className="font-display text-[clamp(2rem,4vw,3.25rem)] leading-[1.02] font-extrabold tracking-[-0.035em]">
            Bring your own brain, or use ours.
          </h2>
          <p className="max-w-xl text-lg leading-8 text-muted-foreground">
            The avatar speaks whatever your server streams. Write that logic yourself, or point the
            SDK at hosted LLMs and let it fall back from one to the next. Both run on your backend,
            and your keys never reach the browser.
          </p>
        </div>
        <div className="mt-14 grid gap-6 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col rounded-2xl border bg-card p-6 sm:p-8">
            <span className="flex items-center gap-2 text-sm font-semibold text-copper">
              <Code2 className="size-5" aria-hidden="true" /> Custom brain
            </span>
            <h3 className="mt-3 font-display text-2xl font-bold tracking-tight">
              Any LLM, agent or RAG pipeline
            </h3>
            <p className="mt-3 leading-7 text-muted-foreground">
              One async Python generator. You get the persona prompt and the SDK-owned history, and
              you yield text. Tools, retrieval and your own guardrails stay in your code.
            </p>
            <CodeBlock
              code={brainSnippets.custom}
              lang="python"
              title="app.py · backend"
              className="mt-6"
            />
            <Link
              href="/docs/brain"
              className="mt-6 inline-flex items-center gap-1.5 self-start font-semibold underline decoration-copper underline-offset-4"
            >
              Write your brain <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
          <div className="flex min-w-0 flex-col rounded-2xl border bg-card p-6 sm:p-8">
            <span className="flex items-center gap-2 text-sm font-semibold text-copper">
              <Shuffle className="size-5" aria-hidden="true" /> Built-in LLMs with fallback
            </span>
            <h3 className="mt-3 font-display text-2xl font-bold tracking-tight">
              Azure OpenAI, Claude and Gemini
            </h3>
            <LlmLogos className="mt-4" />
            <p className="mt-3 leading-7 text-muted-foreground">
              Configure the built-in adapters and model order in Python. The first words are held
              back for a moment, so a failed reply is replaced before the avatar speaks.
            </p>
            <CodeBlock
              code={brainSnippets.builtin}
              lang="python"
              title="app.py · backend"
              className="mt-6"
            />
            <ul
              className="mt-6 flex flex-wrap gap-2"
              aria-label="Failures that move to the next LLM"
            >
              {llmFailures.map((failure) => (
                <li
                  key={failure}
                  className="rounded-full border border-dashed px-3 py-1 text-sm text-muted-foreground"
                >
                  {failure}
                </li>
              ))}
            </ul>
            <Link
              href="/docs/llm-fallback"
              className="mt-6 inline-flex items-center gap-1.5 self-start font-semibold underline decoration-copper underline-offset-4"
            >
              Set up LLM fallback <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </section>

      {/* Failover + cost safety */}
      <section className="mx-auto max-w-7xl px-5 py-20 sm:px-8 lg:py-28">
        <div className="grid items-center gap-12 lg:grid-cols-2">
          <div>
            <h2 className="font-display text-[clamp(2rem,4vw,3.25rem)] leading-[1.02] font-extrabold tracking-[-0.035em]">
              Billed by the minute, so nothing is left running.
            </h2>
            <p className="mt-5 max-w-xl text-lg leading-8 text-muted-foreground">
              Avatar sessions cost money until they stop. Six independent layers make sure they do,
              even when the tab is killed or the server crashes.
            </p>
          </div>
          <Image
            src="/illustrations/budgeting.svg"
            alt=""
            width={800}
            height={600}
            className="mx-auto hidden w-full max-w-md lg:block"
          />
        </div>
        <div className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {safety.map(({ icon: Icon, title, body }) => (
            <div key={title} className="rounded-2xl border bg-card p-6">
              <Icon className="size-6 text-copper" aria-hidden="true" />
              <h3 className="mt-4 font-display text-lg font-bold tracking-tight">{title}</h3>
              <p className="mt-2 leading-7 text-muted-foreground">{body}</p>
            </div>
          ))}
        </div>
        <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-dashed p-5 text-sm">
          <RotateCcw className="size-5 text-copper" aria-hidden="true" />
          <code className="font-mono">ixylor-persona list</code>
          <code className="font-mono">ixylor-persona kill-all</code>
          <span className="text-muted-foreground">
            See and end every session this SDK opened, from any terminal.
          </span>
        </div>
      </section>

      {/* Packages */}
      <section className="border-t bg-muted/50">
        <div className="mx-auto max-w-7xl px-5 py-20 sm:px-8">
          <h2 className="font-display text-[clamp(2rem,4vw,3rem)] font-extrabold tracking-[-0.035em]">
            Three packages, one release.
          </h2>
          <p className="mt-4 max-w-2xl text-lg leading-8 text-muted-foreground">
            One backend package for your Python server, and two frontend packages for the browser.
            Install each where it runs.
          </p>
          <div className="mt-10 grid gap-4 lg:grid-cols-3">
            {packages.map((pkg) => (
              <a
                key={pkg.name}
                href={pkg.href}
                target="_blank"
                rel="noreferrer"
                className="group rounded-2xl border bg-card p-6 transition-colors hover:border-copper"
              >
                <span className="flex items-center gap-2 text-sm text-muted-foreground">
                  <BrandIcon name={pkg.icon} brand size={18} /> {pkg.registry}
                  <span
                    className={
                      pkg.side === 'Backend'
                        ? 'ml-auto rounded-full border border-copper/50 bg-copper/10 px-2.5 py-0.5 text-xs font-semibold text-foreground'
                        : 'ml-auto rounded-full border border-ink/25 bg-ink/5 px-2.5 py-0.5 text-xs font-semibold text-foreground dark:border-skin/30 dark:bg-skin/5'
                    }
                  >
                    {pkg.side}
                  </span>
                </span>
                <span className="mt-3 block font-mono text-lg font-semibold">{pkg.name}</span>
                <span className="mt-2 block leading-7 text-muted-foreground">{pkg.body}</span>
                <span className="mt-4 inline-flex items-center gap-1 text-sm font-semibold">
                  View on {pkg.registry}{' '}
                  <ArrowRight
                    className="size-4 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
              </a>
            ))}
          </div>
          <div className="mt-12 flex flex-wrap items-center gap-x-8 gap-y-4 text-muted-foreground">
            <span className="text-sm">Built for</span>
            {stack.map((item) => (
              <span key={item.name} className="flex items-center gap-2 text-sm font-medium">
                <BrandIcon name={item.icon} size={18} /> {item.name}
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="bg-ink text-ink-text">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-8 px-5 py-16 sm:px-8 lg:flex-row lg:items-center">
          <div>
            <h2 className="font-display text-[clamp(1.75rem,3.5vw,2.75rem)] font-extrabold tracking-[-0.03em]">
              Put a face on your LLM today.
            </h2>
            <p className="mt-3 text-ink-muted">MIT licensed. Your keys, your brain, your server.</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/docs/quick-start"
              className="inline-flex h-11 items-center gap-2 rounded-lg bg-skin px-5 font-semibold text-ink-deep hover:bg-peach"
            >
              Start building <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
            <a
              href={site.github}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-11 items-center gap-2 rounded-lg border border-ink-line px-5 font-semibold hover:bg-ink-2"
            >
              <BrandIcon name="github" size={16} /> ixylor/persona
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
