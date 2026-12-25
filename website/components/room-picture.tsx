import { Camera, Hand, Mic, PhoneOff, Volume2, type LucideIcon } from 'lucide-react';
import { ProviderLogo } from '@/components/logos';

const controls: readonly { label: string; icon: LucideIcon }[] = [
  { label: 'Microphone', icon: Mic },
  { label: 'Camera', icon: Camera },
  { label: 'Speaker', icon: Volume2 },
  { label: 'Interrupt', icon: Hand },
  { label: 'End', icon: PhoneOff },
];

const tag =
  'absolute inline-flex min-h-9 items-center rounded-full px-4 text-[0.9375rem] font-bold text-ink';

/** A drawing of the ready-made room while a call rejoins. It is a picture, so nothing is a button. */
export function RoomPicture() {
  return (
    <div
      role="img"
      aria-label="The call room: the avatar, its provider, a control to switch provider, a notice that the connection was lost, and controls to talk, choose devices, interrupt and end"
      className="overflow-hidden rounded-2xl bg-ink text-white"
    >
      <div className="relative">
        <img
          src="/video/tavus-poster.jpg"
          alt=""
          loading="lazy"
          className="aspect-[16/10] w-full object-cover object-bottom"
        />
        <span className={`${tag} top-4 left-4 bg-pink`}>
          <ProviderLogo name="Tavus" className="h-3.5" />
        </span>
        <span className={`${tag} top-4 right-4 bg-white`}>Switch provider</span>
        <span className={`${tag} bottom-4 left-4 bg-coral`}>Connection lost. Rejoining…</span>
      </div>
      <div className="p-4">
        <div className="flex min-h-12 items-center justify-center rounded-full bg-pink font-bold text-ink">
          Hold to talk
        </div>
        <div className="mt-3 grid grid-cols-5 gap-2 text-center text-[clamp(0.6875rem,0.55rem+0.5vw,0.875rem)] font-semibold">
          {controls.map(({ label, icon: Icon }) => (
            <span key={label} className="flex flex-col items-center gap-1.5">
              <span className="flex size-11 items-center justify-center rounded-full bg-white/12">
                <Icon className="size-5" />
              </span>
              {label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
