import Link from 'next/link';
import { AgentSetup } from '@/components/agent-setup';
import { BrandIcon } from '@/components/brand-icon';
import { CallDemo } from '@/components/call-demo';
import { CallEvents } from '@/components/call-events';
import { CallMap } from '@/components/call-map';
import { CodeBlock } from '@/components/code-block';
import { CodeTour } from '@/components/code-tour';
import { FailoverLanes } from '@/components/failover-lanes';
import { FeatureIndex } from '@/components/feature-index';
import { Install } from '@/components/install';
import { LanguageDemo } from '@/components/language-demo';
import { LlmDemo } from '@/components/llm-demo';
import { NewMark } from '@/components/new-mark';
import { PersonSwitch } from '@/components/person-switch';
import { RoomPicture } from '@/components/room-picture';
import { SpeakingFace } from '@/components/speaking-face';
import { TurnTracks } from '@/components/turn-tracks';
import { site } from '@/lib/site';
import { brainSnippets } from '@/lib/snippets';

/** One turn of a call, in order. The numbers match the drawing above them. */
const steps = [
  {
    title: 'Your server opens the call',
    body: 'Your app asks your server, in Python or Node.js, to start. The server checks who is asking and how many calls are open, then returns a short-lived grant. Provider keys never reach the browser.',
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

/** The three places a reply can come from. */
const llmWays = [
  {
    title: 'Built in',
    body: 'Azure OpenAI, Claude and Gemini, also through Vertex AI. Add their keys and an order, and there is nothing else to write.',
    href: '/docs/llm-fallback',
    link: 'Set up built-in LLMs',
  },
  {
    title: 'Your own function',
    body: 'Yield text from any LLM or agent. Run tools and search inside it. It can stand in the same order as the built-in ones.',
    href: '/docs/brain',
    link: 'Write your brain',
  },
  {
    title: 'Your provider’s LLM',
    body: 'Use the LLM that Anam or Tavus hosts, with no LLM code of your own. Backups and events for each turn need one of the other two.',
    href: '/docs/provider-setup#b-the-providers-own-llm',
    link: 'Use a hosted LLM',
  },
];

const llmFacts = [
  {
    title: 'Failed starts stay silent',
    body: 'The first three words wait for up to 0.6 s, so most failures are never spoken.',
  },
  {
    title: 'A broken LLM gets a rest',
    body: 'After three errors or timeouts in a row, it is skipped for 30 s.',
  },
  {
    title: 'An order per persona',
    body: 'Each persona can choose its own LLMs and its own last line.',
  },
  {
    title: 'Keys stay on your server',
    body: 'They never reach the browser or the avatar provider, and prompts are never logged.',
  },
];

const rooms = [
  {
    title: 'The ready room',
    body: 'One component with permissions, devices, transcript, notices and keyboard control.',
    href: '/docs/react#personaroom',
  },
  {
    title: 'React hooks',
    body: 'Session, transcript, devices, permissions and push to talk, under your own design.',
    href: '/docs/react#exported-hooks',
  },
  {
    title: 'Any other framework',
    body: 'The browser client has no React in it. Give it an element and it runs the call there.',
    href: '/docs/browser-client',
  },
  {
    title: 'Camera for avatars that see',
    body: 'A Tavus avatar can watch the user’s camera, if you allow it and the user turns it on.',
    href: '/docs/browser-client#camera',
  },
];

/** What ends a call nobody ended. `share` is the time on a scale where 15 minutes fills the row. */
const endings: { when: string; time: string; share: number; how: string; isNew?: boolean }[] = [
  {
    when: 'The user presses End or closes the tab',
    time: 'At once',
    share: 0,
    how: 'The browser tells the server on its way out, and the server stops the provider. If that message is lost, the 30-second check below stops it.',
  },
  {
    when: 'The browser crashes or goes offline',
    time: '30 seconds',
    share: 1 / 30,
    how: 'The browser checks in every 10 s. After 30 s without a check-in, the server stops the provider. The user then has 60 s to come back.',
  },
  {
    when: 'Nobody speaks',
    time: '5 minutes',
    share: 1 / 3,
    isNew: true,
    how: 'With idle detection on. You hear about it after 3 minutes and can ask if the user is still there. Both times are yours to set.',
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
      <section className="overflow-hidden">
        <CallDemo>
          <h1 className="title-1">Talking avatars that don’t drop the call</h1>
          <p className="mt-6 max-w-[34rem] text-lg leading-relaxed text-muted-foreground lg:text-xl lg:leading-relaxed">
            Put a live Anam or Tavus avatar in your app, with your own LLM behind it. The SDK
            connects the call, keeps it alive when something fails, and closes it when it is over.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/docs/local-mode" className="btn btn-solid">
              Try it without keys
            </Link>
            <Link href="#features" className="btn btn-line">
              See every feature
            </Link>
          </div>
          <p className="mt-4 text-[0.9375rem] text-muted-foreground">
            Runs on your computer. No account, no cost.
          </p>
        </CallDemo>
      </section>

      <section id="bundle" className="page py-16 lg:py-24">
        <div className="grid gap-x-14 gap-y-4 lg:grid-cols-2">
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

      <section id="people" className="bg-muted">
        <div className="page py-16 lg:py-24">
          <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">Switch the person, keep the app</h2>
            <p className="lead max-w-[36rem]">
              A persona is a face, a voice, instructions and an LLM. Choose one for each call, from
              your own code or database.
            </p>
          </div>
          <div className="mt-8">
            <PersonSwitch />
          </div>
          <p className="mt-10">
            <Link href="/docs/runtime-personas" className="text-link">
              Choose a persona in code
            </Link>
          </p>
        </div>
      </section>

      <section id="llm">
        <div className="page py-16 lg:py-24">
          <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">Bring any LLM, and give it backups</h2>
            <p className="lead max-w-[36rem]">
              Name your LLMs in the order you want. When one fails, the next one answers in the same
              turn. Break the first one and see.
            </p>
          </div>
          <div className="mt-10">
            <LlmDemo />
          </div>
          <div className="mt-16 grid gap-x-14 gap-y-10 border-t pt-12 lg:mt-20 lg:grid-cols-3">
            {llmWays.map((way) => (
              <div key={way.title}>
                <h3 className="title-3">{way.title}</h3>
                <p className="mt-2 text-muted-foreground">{way.body}</p>
                <p className="mt-3">
                  <Link href={way.href} className="text-link">
                    {way.link}
                  </Link>
                </p>
              </div>
            ))}
          </div>
          <div className="mt-12 grid gap-x-8 gap-y-8 lg:grid-cols-2">
            <CodeBlock code={brainSnippets.custom} lang="python" title="Your own function" />
            <CodeBlock code={brainSnippets.builtin} lang="python" title="Built in, with backups" />
          </div>
          <div className="mt-14 grid gap-x-10 gap-y-8 sm:grid-cols-2 lg:grid-cols-4">
            {llmFacts.map((fact) => (
              <div key={fact.title}>
                <h3 className="title-3">{fact.title}</h3>
                <p className="mt-2 text-muted-foreground">{fact.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="talk" className="page py-16 lg:py-24">
        <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
          <h2 className="title-2">People pause when they think</h2>
          <p className="lead max-w-[36rem]">
            Let the avatar listen for the end of a sentence, or let the user hold a button until
            they are done. They can change between the two during a call.
          </p>
        </div>
        <div className="mt-12">
          <TurnTracks />
        </div>
        <p className="mt-4 text-muted-foreground">
          Hold Space or the button, or tap on a phone. Escape throws the words away. With an LLM
          your provider hosts, the button only mutes the microphone.{' '}
          <Link href="/docs/push-to-talk" className="text-link">
            Push to talk
          </Link>
        </p>
        <div className="mt-14 grid gap-x-14 gap-y-10 border-t pt-10 lg:grid-cols-3">
          <div>
            <h3 className="title-3">Interrupt it</h3>
            <p className="mt-2 text-muted-foreground">
              The user can talk over the avatar. It stops, your LLM is cancelled, and an answer cut
              off on the way is marked in the history.
            </p>
          </div>
          <div>
            <h3 className="title-3">
              Give it exact words
              <NewMark />
            </h3>
            <p className="mt-2 text-muted-foreground">
              <code className="font-mono text-[0.9em] font-semibold text-foreground">
                say(&quot;You have two minutes left.&quot;)
              </code>{' '}
              speaks your line, from the browser or your server. Your LLM is not asked, but knows it
              afterwards.
            </p>
          </div>
          <div>
            <h3 className="title-3">
              Direct how it acts
              <NewMark />
            </h3>
            <p className="mt-2 text-muted-foreground">
              Anam’s Cara 4 avatars can be warm, playful or supportive. Pick a style, or describe
              your own.
            </p>
          </div>
        </div>
        <div className="mt-16">
          <LanguageDemo />
        </div>
      </section>

      <section className="page pb-20 lg:pb-28">
        <div className="border-t pt-14 lg:pt-20">
          <h2 className="title-2 max-w-[18em]">A lost connection is not the end of the call</h2>
          <div className="mt-12">
            <FailoverLanes />
          </div>
          <p className="mt-10 flex flex-wrap gap-x-8 gap-y-3">
            <Link href="/docs/failover" className="text-link">
              Avatar failover
            </Link>
            <Link href="/docs/failover#when-the-connection-drops" className="text-link">
              When the connection drops
            </Link>
          </p>
        </div>
      </section>

      <section id="events" className="bg-muted">
        <div className="page py-16 lg:py-24">
          <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">Your app hears the whole call</h2>
            <p className="lead max-w-[36rem]">
              One function on your server gets the events of a call, in order. Pick one to see when
              it comes and what it tells you.
            </p>
          </div>
          <div className="mt-12 lg:mt-16">
            <CallEvents />
          </div>
          <p className="mt-10">
            <Link href="/docs/hooks-and-transcripts" className="text-link">
              Every event and turn
            </Link>
          </p>
        </div>
      </section>

      <section id="room" className="page py-16 lg:py-24">
        <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
          <h2 className="title-2">Use our room, or build yours</h2>
          <p className="lead max-w-[36rem]">
            The React room has every control a call needs. Take it as it is, change its colours and
            words, or use only the hooks.
          </p>
        </div>
        <div className="mt-12 grid items-center gap-x-14 gap-y-10 lg:grid-cols-[1.4fr_1fr]">
          <RoomPicture />
          <ul className="space-y-7">
            {rooms.map((room) => (
              <li key={room.title}>
                <h3 className="title-3">
                  <Link href={room.href} className="underline-offset-4 hover:underline">
                    {room.title}
                  </Link>
                </h3>
                <p className="mt-1.5 text-muted-foreground">{room.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section id="cost" className="bg-muted">
        <div className="page py-16 lg:py-24">
          <div className="grid gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">A forgotten call ends itself</h2>
            <p className="lead max-w-[36rem]">
              Providers bill for as long as a call is open. This is how long one can stay open after
              something goes wrong.
            </p>
          </div>
          <ul className="mt-14 space-y-10">
            {endings.map((ending) => (
              <li key={ending.when}>
                <div className="flex flex-wrap items-baseline justify-between gap-x-6">
                  <h3 className="title-3">
                    {ending.when}
                    {ending.isNew ? <NewMark /> : null}
                  </h3>
                  <p className="font-display text-2xl font-semibold tracking-tight">
                    {ending.time}
                  </p>
                </div>
                <div className="mt-2 h-1.5 rounded-full bg-border" aria-hidden="true">
                  <div
                    className="h-full min-w-1.5 rounded-full bg-foreground"
                    style={{ width: `${(ending.share * 100).toFixed(2)}%` }}
                  />
                </div>
                <p className="mt-2 text-muted-foreground">{ending.how}</p>
              </li>
            ))}
          </ul>
          <div className="mt-16 grid gap-x-14 gap-y-8 border-t pt-10 lg:grid-cols-3">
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

      <section>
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
                    it holds after a switch too.
                  </span>
                </li>
              </ul>
            </div>
            <CodeTour />
          </div>
        </div>
      </section>

      <section id="features" className="border-t">
        <div className="page pt-16 pb-8 lg:pt-24 lg:pb-14">
          <div className="grid items-end gap-x-14 gap-y-4 lg:grid-cols-2">
            <h2 className="title-2">Everything it does</h2>
            <p className="lead">
              Each line opens its guide. <NewMark /> marks the latest additions.
            </p>
          </div>
          <div className="mt-12">
            <FeatureIndex />
          </div>
        </div>
      </section>

      <section className="relative overflow-hidden border-t">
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
