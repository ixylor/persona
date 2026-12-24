import { X } from 'lucide-react';
import { siClaude, siGooglegemini } from 'simple-icons';
import { OPENAI_PATH, ProviderLogo } from '@/components/logos';
import { cn } from '@/lib/utils';

function LlmName({ path, name }: { path: string; name: string }) {
  return (
    <span className="flex items-center gap-2 font-display font-extrabold sm:text-lg">
      <svg viewBox="0 0 24 24" className="size-5 shrink-0" fill="currentColor" aria-hidden="true">
        <path d={path} />
      </svg>
      {name}
    </span>
  );
}

/** One bar that stops, the reason, and the bar that carries on in its place. */
function Lane({
  from,
  reason,
  to,
  then,
}: {
  from: React.ReactNode;
  reason: string;
  to: React.ReactNode;
  then?: React.ReactNode;
}) {
  return (
    <div className="flex h-16 items-stretch sm:h-20">
      <div className="flex w-[32%] items-center rounded-l-lg bg-cobalt px-3 text-white sm:px-6">
        {from}
      </div>
      <div className="flex w-[22%] items-center justify-center gap-1.5 bg-[repeating-linear-gradient(90deg,var(--cobalt)_0_3px,transparent_3px_10px)] px-1 sm:w-[18%]">
        <span className="flex items-center gap-1.5 rounded-full bg-coral p-1.5 text-sm font-bold text-ink lg:px-3 lg:py-1">
          <X className="size-4 shrink-0" strokeWidth={3} aria-hidden="true" />
          <span className="max-lg:sr-only">{reason}</span>
        </span>
      </div>
      <div
        className={cn(
          'flex flex-1 items-center bg-pink px-3 text-ink sm:px-6',
          then ? 'max-sm:rounded-r-lg' : 'rounded-r-lg',
        )}
      >
        {to}
      </div>
      {then ? (
        <div className="hidden w-[20%] items-center rounded-r-lg border-2 border-l-0 border-dashed border-muted-foreground px-6 text-muted-foreground sm:flex">
          {then}
        </div>
      ) : null}
    </div>
  );
}

function Points({ title, items }: { title: string; items: readonly string[] }) {
  return (
    <div>
      <p className="font-bold">{title}</p>
      <ul className="mt-2 space-y-1 text-muted-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** The two independent backups: another avatar provider, and another LLM. */
export function FailoverLanes() {
  return (
    <div className="space-y-16">
      <div>
        <h3 className="title-3">If the avatar fails, the call moves to the next provider</h3>
        <div className="mt-5">
          <Lane
            from={<ProviderLogo name="Anam" className="h-4 sm:h-6" />}
            reason="stalled"
            to={<ProviderLogo name="Tavus" className="h-4 sm:h-6" />}
          />
        </div>
        <div className="mt-6 grid gap-x-14 gap-y-6 sm:grid-cols-2">
          <Points
            title="When it moves"
            items={[
              'The provider does not start within 15 s',
              'No new video arrives for 8 s',
              'The connection fails, or the user asks to switch',
            ]}
          />
          <Points
            title="What the user keeps"
            items={[
              'The same room and transcript',
              'Push to talk or hands-free, mute and devices',
              'The same time limit',
            ]}
          />
        </div>
      </div>
      <div>
        <h3 className="title-3">If your LLM fails, the next one writes the reply</h3>
        <div className="mt-5">
          <Lane
            from={<LlmName path={siClaude.path} name="Claude" />}
            reason="no answer"
            to={<LlmName path={OPENAI_PATH} name="Azure OpenAI" />}
            then={<LlmName path={siGooglegemini.path} name="Gemini" />}
          />
        </div>
        <div className="mt-6 grid gap-x-14 gap-y-6 sm:grid-cols-2">
          <Points
            title="When it moves"
            items={[
              'The LLM returns an error, or nothing at all',
              'No text arrives within 6 s',
              'It refuses, or a content filter stops it',
            ]}
          />
          <Points
            title="What the user hears"
            items={[
              'Usually nothing. The first three words wait for up to 0.6 s, so most failed starts are never spoken.',
            ]}
          />
        </div>
      </div>
    </div>
  );
}
