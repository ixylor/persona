import Link from 'next/link';
import { AgentSetup } from '@/components/agent-setup';
import { BrandIcon } from '@/components/brand-icon';
import { CallDemo } from '@/components/call-demo';
import { CallMap } from '@/components/call-map';
import { CodeBlock } from '@/components/code-block';
import { CodeTour } from '@/components/code-tour';
import { FailoverLanes } from '@/components/failover-lanes';
import { Install } from '@/components/install';
import { SpeakingFace } from '@/components/speaking-face';
import { site } from '@/lib/site';
import { brainSnippets } from '@/lib/snippets';

/** One turn of a call, in order. The numbers match the drawing above them. */
const steps = [
  {
    title: 'Your server opens the call',
    body: 'Your app asks your FastAPI route to start. The server checks who is asking and how many calls are open, then returns a short-lived grant. Provider keys never reach the browser.',
  },
  {
    title: 'The browser joins the provider',
    body: 'Video, sound and the microphone go straight between the browser and Anam or Tavus over WebRTC. Your server carries no media.',
  },
  {
    title: 'Your LLM writes the reply',
    body: 'The provider turns speech into text and asks your server. Your LLM streams the answer and the avatar speaks it. You can also use the LLM your provider hosts.',
  },
];

/** What ends a call nobody ended. `share` is the time on a scale where 15 minutes fills the row. */
const endings = [
  {
    when: 'The user presses End or closes the tab',
    time: 'At once',
    share: 0,
    how: 'The browser tells the server on its way out, and the server stops the provider. If that message is lost, the 30-second check below ends the call.',
  },
  {
    when: 'The browser crashes or goes offline',
    time: '30 seconds',
    share: 1 / 30,
    how: 'The browser checks in every 10 s. After 30 s without a check-in, the server ends the call.',
  },
  {
    when: 'Your server crashes',
    time: '15 minutes at most',
    share: 1,
    how: 'Every call starts with a time limit that the provider enforces. Set it from 30 s to 60 minutes.',
  },
];

/** Landing page. */
export default function Home() {
  return (
    <main id="main">
      <section className="field-cobalt overflow-hidden">
        <CallDemo>
          <h1 className="title-1">Talking avatars that don’t drop the call</h1>
          <p className="mt-6 max-w-[34rem] text-lg leading-relaxed text-muted-foreground lg:text-xl lg:leading-relaxed">
            Put a live Anam or Tavus avatar in your app, with your own LLM behind it. The SDK
            connects the call, moves it to the other provider when one fails, and closes it when it
            is over.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/docs/local-mode" className="btn btn-solid">
              Try it without keys
            </Link>
            <Link href="/docs/quick-start" className="btn btn-line">
              Quick start
            </Link>
          </div>
          <p className="mt-4 text-[0.9375rem] text-muted-foreground">
            Runs on your computer. No account, no cost.
          </p>
        </CallDemo>
      </section>

      <section className="page py-16 lg:py-24" aria-labelledby="install">
        <h2 id="install" className="title-2">
          Install it on both sides
        </h2>
        <div className="mt-10">
          <Install />
        </div>
        <div className="mt-12">
          <AgentSetup />
        </div>
      </section>

      <section id="bundle" className="page pb-20 lg:pb-28">
        <div className="grid gap-x-14 gap-y-4 border-t-2 border-foreground pt-14 lg:grid-cols-2 lg:pt-20">
          <h2 className="title-2">One API for Anam and Tavus</h2>
          <p className="lead max-w-[36rem]">
            Each provider has its own SDK, its own way to call your LLM and its own rules for ending
            a call. You write one server route and one room, and choose the provider in code.
          </p>
        </div>
        <div className="mt-14">
          <CallMap />
        </div>
        <ol className="mt-14 grid gap-x-14 gap-y-10 lg:grid-cols-3">
          {steps.map((step, i) => (
            <li key={step.title}>
              <h3 className="title-3 flex gap-3">
                <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-lg text-background">
                  {i + 1}
                </span>
                <span className="pt-0.5">{step.title}</span>
              </h3>
              <p className="mt-3 text-muted-foreground">{step.body}</p>
            </li>
          ))}
        </ol>
        <p className="mt-10">
          <Link href="/docs/how-it-works" className="text-link">
            Follow a call from start to end
          </Link>
        </p>
      </section>

      <section className="page pb-20 lg:pb-28">
        <div className="border-t-2 border-foreground pt-14 lg:pt-20">
          <h2 className="title-2 max-w-[18em]">Two things can fail, and each has a backup</h2>
          <div className="mt-12">
            <FailoverLanes />
          </div>
          <p className="mt-10 flex flex-wrap gap-x-8 gap-y-3">
            <Link href="/docs/failover" className="text-link">
              Avatar failover
            </Link>
            <Link href="/docs/llm-fallback" className="text-link">
              LLM fallback
            </Link>
          </p>
        </div>
      </section>

      <section className="field-ink">
        <div className="page py-16 lg:py-24">
          <div className="grid gap-x-14 gap-y-10 lg:grid-cols-[1fr_1.7fr]">
            <div>
              <h2 className="title-2">The code you write</h2>
              <p className="lead mt-5">
                A function that answers, a persona, a start route and a React room. The SDK looks
                after the rest: history, turns, switching and clean-up.
              </p>
              <ul className="mt-8 space-y-5">
                <li>
                  <strong className="block">Personas come from anywhere</strong>
                  <span className="text-muted-foreground">
                    Build them in code from your database, or keep them in files.
                  </span>
                </li>
                <li>
                  <strong className="block">Push to talk waits for you</strong>
                  <span className="text-muted-foreground">
                    With your own LLM, the avatar answers when the user lets go, not when they
                    pause.
                  </span>
                </li>
                <li>
                  <strong className="block">One language for the whole call</strong>
                  <span className="text-muted-foreground">
                    Set <code className="font-mono text-[0.9em]">language=&quot;es&quot;</code> and
                    it holds after a switch too. New in 0.4.4.
                  </span>
                </li>
              </ul>
            </div>
            <CodeTour />
          </div>

          <div id="brain" className="mt-20 border-t pt-14 lg:mt-24 lg:pt-20">
            <h2 className="title-2 max-w-[18em]">
              Write the replies yourself, or use a built-in LLM
            </h2>
            <div className="mt-12 grid gap-x-14 gap-y-14 lg:grid-cols-2">
              <div className="min-w-0">
                <h3 className="title-3">Your own function</h3>
                <p className="mt-2 text-muted-foreground lg:min-h-[3.5rem]">
                  You get the prompt and the history, and you yield text. Any LLM, agent or search
                  step fits.
                </p>
                <CodeBlock
                  code={brainSnippets.custom}
                  lang="python"
                  title="app.py, backend"
                  className="mt-6"
                />
                <p className="mt-5">
                  <Link href="/docs/brain" className="text-link">
                    Write your brain
                  </Link>
                </p>
              </div>
              <div className="min-w-0">
                <h3 className="title-3">Azure OpenAI, Claude and Gemini</h3>
                <p className="mt-2 text-muted-foreground lg:min-h-[3.5rem]">
                  Name them in the order you want. When one fails, the next one answers.
                </p>
                <CodeBlock
                  code={brainSnippets.builtin}
                  lang="python"
                  title="app.py, backend"
                  className="mt-6"
                />
                <p className="mt-5">
                  <Link href="/docs/llm-fallback" className="text-link">
                    Set up built-in LLMs
                  </Link>
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="cost" className="field-pink">
        <div className="page py-16 lg:py-24">
          <div className="grid gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">A forgotten call ends itself</h2>
            <p className="lead max-w-[36rem]">
              Providers bill for as long as a call is open. This is how long one can stay open after
              something goes wrong, with the default settings.
            </p>
          </div>
          <ul className="mt-14 space-y-10">
            {endings.map((ending) => (
              <li key={ending.when}>
                <div className="flex flex-wrap items-baseline justify-between gap-x-6">
                  <h3 className="title-3">{ending.when}</h3>
                  <p className="font-display text-[clamp(1.5rem,1.2rem+1.2vw,2.25rem)] font-black tracking-tight">
                    {ending.time}
                  </p>
                </div>
                <div className="mt-2 h-5 bg-[var(--pink-field-line)]/45" aria-hidden="true">
                  <div
                    className="h-full min-w-1.5 bg-[var(--pink-field-bar)]"
                    style={{ width: `${(ending.share * 100).toFixed(2)}%` }}
                  />
                </div>
                <p className="mt-2 text-muted-foreground">{ending.how}</p>
              </li>
            ))}
          </ul>
          <div className="mt-16 grid gap-x-14 gap-y-8 border-t-2 border-foreground pt-10 lg:grid-cols-3">
            <div>
              <h3 className="title-3">A limit on open calls</h3>
              <p className="mt-2 text-muted-foreground">
                Three at a time by default. The next start gets a 429 instead of a bill.
              </p>
            </div>
            <div>
              <h3 className="title-3">Only its own calls</h3>
              <p className="mt-2 text-muted-foreground">
                The SDK marks each call it opens and leaves the others on your provider account
                alone.
              </p>
            </div>
            <div>
              <h3 className="title-3">A command to end them all</h3>
              <p className="mt-2 text-muted-foreground">
                <code className="font-mono font-semibold text-foreground">ixylor-persona list</code>{' '}
                shows open calls.{' '}
                <code className="font-mono font-semibold text-foreground">
                  ixylor-persona kill-all
                </code>{' '}
                ends them.
              </p>
            </div>
          </div>
          <p className="mt-10">
            <Link href="/docs/cost-safety" className="text-link">
              Every limit and its default
            </Link>
          </p>
        </div>
      </section>

      <section className="field-cobalt relative overflow-hidden">
        <SpeakingFace className="absolute bottom-0 left-0 h-56 sm:h-72 lg:h-[26rem]" />
        <div className="page relative grid pt-16 pb-72 sm:pb-88 lg:min-h-[34rem] lg:grid-cols-[1fr_1.35fr] lg:pt-24 lg:pb-52">
          <div className="lg:col-start-2">
            <h2 className="title-2">Your first call costs nothing</h2>
            <p className="lead mt-4 max-w-[34rem]">
              Run the server, your code and the room on your computer, and type instead of talking.
              Add provider keys when you want a face.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/docs/local-mode" className="btn btn-solid">
                Try it without keys
              </Link>
              <a href={site.github} target="_blank" rel="noreferrer" className="btn btn-line">
                <BrandIcon name="github" size={18} />
                View the source
              </a>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
