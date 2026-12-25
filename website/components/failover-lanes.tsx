import { X } from 'lucide-react';
import { ProviderLogo } from '@/components/logos';
import { NewMark } from '@/components/new-mark';

/** One bar that stops, the reason, and the bar that carries on in its place. */
function Lane({
  from,
  reason,
  to,
}: {
  from: React.ReactNode;
  reason: string;
  to: React.ReactNode;
}) {
  return (
    <div className="flex h-14 items-stretch sm:h-16">
      <div className="flex w-[32%] items-center rounded-l-lg bg-fill px-3 sm:px-6">{from}</div>
      <div className="flex w-[22%] items-center justify-center gap-1.5 bg-[repeating-linear-gradient(90deg,var(--border)_0_2px,transparent_2px_9px)] px-1 sm:w-[18%]">
        <span className="flex items-center gap-1.5 bg-background px-2 py-1 text-[0.9375rem] font-medium text-trouble">
          <X className="size-4 shrink-0" strokeWidth={2.5} aria-hidden="true" />
          <span className="max-lg:sr-only">{reason}</span>
        </span>
      </div>
      <div className="flex flex-1 items-center rounded-r-lg bg-live px-3 text-live-foreground sm:px-6">
        {to}
      </div>
    </div>
  );
}

function Points({ title, items }: { title: string; items: readonly string[] }) {
  return (
    <div>
      <p className="font-semibold">{title}</p>
      <ul className="mt-2 space-y-1 text-muted-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** What keeps a call going: another provider when one fails, the same one when the user drops out. */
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
              'Video stops for 8 s and a restart does not help',
              'The provider refuses or closes the call, or the user asks to switch',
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
        <h3 className="title-3">
          If the user’s connection drops, the call waits for them
          <NewMark />
        </h3>
        <div className="mt-5">
          <Lane
            from={<ProviderLogo name="Anam" className="h-4 sm:h-6" />}
            reason="offline"
            to={<ProviderLogo name="Anam" className="h-4 sm:h-6" />}
          />
        </div>
        <div className="mt-6 grid gap-x-14 gap-y-6 sm:grid-cols-2">
          <Points
            title="What brings it back"
            items={[
              'A lost connection, also a few in a row',
              'A closed laptop, with its microphone opened again',
              'Up to five times in one call',
            ]}
          />
          <Points
            title="What it costs while it waits"
            items={[
              'The server asks the provider to stop after 30 s without a sign from the browser.',
              'The call is then held for 60 s more. You can change both times.',
            ]}
          />
        </div>
      </div>
    </div>
  );
}
