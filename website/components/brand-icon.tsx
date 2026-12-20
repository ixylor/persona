import {
  siFastapi,
  siGithub,
  siNextdotjs,
  siNpm,
  siPypi,
  siPython,
  siReact,
  siVercel,
  type SimpleIcon,
} from 'simple-icons';
import { cn } from '@/lib/utils';

const icons = {
  github: siGithub,
  npm: siNpm,
  pypi: siPypi,
  python: siPython,
  react: siReact,
  fastapi: siFastapi,
  nextjs: siNextdotjs,
  vercel: siVercel,
} satisfies Record<string, SimpleIcon>;

/** Names of the brand icons the site uses. */
export type BrandName = keyof typeof icons;

/** A brand logo from Simple Icons, drawn in the current text colour unless `brand` is set. */
export function BrandIcon({
  name,
  size = 18,
  brand = false,
  className,
}: {
  /** Which brand. */
  name: BrandName;
  /** Size in pixels. */
  size?: number;
  /** Use the brand's own colour. */
  brand?: boolean;
  /** Extra classes. */
  className?: string;
}) {
  const icon = icons[name];
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      className={cn('shrink-0', className)}
      fill={brand ? `#${icon.hex}` : 'currentColor'}
    >
      <path d={icon.path} />
    </svg>
  );
}
