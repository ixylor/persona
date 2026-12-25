import { HEAD_PATH } from '@/components/logo';
import { cn } from '@/lib/utils';

/** The logo's profile, drawn large, with the voice line leaving its mouth. Decoration only. */
export function SpeakingFace({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 560 400"
      className={cn('overflow-visible', className)}
      aria-hidden="true"
      preserveAspectRatio="xMinYMax meet"
    >
      <path d={HEAD_PATH} transform="translate(-130 -38) scale(7.2)" className="fill-border" />
      <path d={HEAD_PATH} transform="translate(-60 -28) scale(7.2)" className="fill-foreground" />
      {Array.from({ length: 150 }, (_, i) => {
        const phrase = Math.abs(Math.sin(i * 0.17 + 0.5));
        const syllable = Math.abs(Math.sin(i * 1.7) * 0.6 + Math.sin(i * 0.83) * 0.4);
        const grow = Math.min(1, 0.25 + i / 14);
        const height = Math.round(8 + 96 * grow * phrase * (0.25 + 0.75 * syllable));
        return (
          <rect
            key={i}
            x={366 + i * 13}
            y={290 - height / 2}
            width="5"
            height={height}
            className="fill-live"
          />
        );
      })}
    </svg>
  );
}
