import { cn } from '@/lib/utils';

/** Human profile, facing right, in a 64 × 64 box. Shared by the mark and the static SVGs. */
export const HEAD_PATH =
  'M23 62C23.4 58.2 22.6 55.4 20.6 53.2C15 48.6 12.6 40.6 14 32C15.8 18.5 27 9.5 38.5 10C47.5 10.4 53 17 53 25.5C53 28.5 52.2 30.5 52.6 32.4L56.4 39.6C57 40.8 56.2 42 54.8 42H53.4C53.9 43.2 53.9 44.2 53.1 45C53.8 45.9 53.6 47.1 52.6 47.7C52.9 49.6 52.1 51.3 50.1 51.8C47.4 52.4 45 52.4 43.4 53.4C42.2 56.2 42.6 59.2 44.2 62Z';

/** Props for {@link LogoMark}. */
export interface LogoMarkProps {
  /** Rendered size in pixels (square). */
  size?: number;
  /** Colour scheme of the surface the mark sits on. */
  tone?: 'auto' | 'light' | 'dark';
  /** Extra classes. */
  className?: string;
  /** Accessible name; omit when the mark sits next to visible text. */
  title?: string;
}

/**
 * The Ixylor Persona mark: a speaking human profile with a second profile behind it. One
 * conversation, and another provider ready to carry it on. Colours come from the `logo-*`
 * classes in globals.css so the mark adapts to light, dark or automatic surfaces.
 */
export function LogoMark({ size = 32, tone = 'auto', className, title }: LogoMarkProps) {
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={cn('shrink-0', `logo-${tone}`, className)}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
    >
      {title ? <title>{title}</title> : null}
      <path d={HEAD_PATH} fill="var(--logo-back)" transform="translate(-13 -4) scale(1.02)" />
      <path
        d={HEAD_PATH}
        fill="var(--logo-front)"
        stroke="var(--logo-gap)"
        strokeWidth={3}
        strokeLinejoin="round"
        transform="translate(-5 0)"
      />
      <path
        d="M54.8 41.2c1.5 1.5 1.5 4.1 0 5.6"
        fill="none"
        stroke="var(--logo-wave)"
        strokeWidth={2.6}
        strokeLinecap="round"
      />
      <path
        d="M58.6 37.8c3.3 3.4 3.3 9 0 12.4"
        fill="none"
        stroke="var(--logo-wave-far)"
        strokeWidth={2.6}
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Props for {@link Logo}. */
export interface LogoProps extends Omit<LogoMarkProps, 'title'> {
  /** Hide the wordmark on small screens. */
  compact?: boolean;
}

/** Mark plus the "ixylor persona" wordmark set in Bricolage Grotesque. */
export function Logo({ size = 34, tone = 'auto', className, compact = false }: LogoProps) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <LogoMark size={size} tone={tone} />
      <span
        className={cn(
          'font-display text-[1.2rem] leading-none tracking-[-0.03em]',
          compact && 'max-sm:sr-only',
        )}
      >
        <span className="font-extrabold">ixylor</span>{' '}
        <span className="font-medium opacity-75">persona</span>
      </span>
    </span>
  );
}
