import { CopyButton } from '@/components/copy-button';
import { highlight, type CodeLang } from '@/lib/highlight';
import { cn } from '@/lib/utils';

/** A highlighted code block with a file name and a copy button (server component). */
export async function CodeBlock({
  code,
  lang,
  title,
  className,
  onInk = false,
}: {
  /** Source to show. */
  code: string;
  /** Language for highlighting. */
  lang: CodeLang;
  /** File name or caption shown above the code. */
  title?: string;
  /** Extra classes on the frame. */
  className?: string;
  /** Render with the dark theme on an ink surface. */
  onInk?: boolean;
}) {
  const html = await highlight(code.trim(), lang);
  return (
    <figure
      className={cn(
        'overflow-hidden rounded-xl border',
        onInk ? 'on-ink border-ink-line bg-ink-deep' : 'border-border bg-code',
        className,
      )}
    >
      <figcaption
        className={cn(
          'flex items-center justify-between gap-3 border-b py-1.5 pr-1.5 pl-4',
          onInk ? 'border-ink-line text-ink-muted' : 'border-border text-muted-foreground',
        )}
      >
        <span className="truncate font-mono text-xs">{title ?? lang}</span>
        <CopyButton
          text={code.trim()}
          label={title ?? `${lang} code`}
          className={onInk ? 'text-ink-muted hover:bg-white/10 hover:text-white' : undefined}
        />
      </figcaption>
      <div
        className="overflow-x-auto py-4 font-mono text-[0.8125rem] leading-6 [&_pre]:min-w-max"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </figure>
  );
}
