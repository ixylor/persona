import { CopyButton } from '@/components/copy-button';
import { highlight, type CodeLang } from '@/lib/highlight';
import { cn } from '@/lib/utils';

/** A highlighted code block with a file name and a copy button (server component). */
export async function CodeBlock({
  code,
  lang,
  title,
  className,
}: {
  /** Source to show. */
  code: string;
  /** Language for highlighting. */
  lang: CodeLang;
  /** File name or caption shown above the code. */
  title: string;
  /** Extra classes on the frame. */
  className?: string;
}) {
  const html = await highlight(code.trim(), lang);
  return (
    <figure className={cn('min-w-0 overflow-hidden rounded-lg border bg-code', className)}>
      <figcaption className="flex items-center justify-between gap-3 border-b py-1 pr-1 pl-5">
        <span className="truncate text-sm font-semibold">{title}</span>
        <CopyButton text={code.trim()} label={title} />
      </figcaption>
      <div
        className="overflow-x-auto py-4 font-mono text-[0.875rem] leading-6 [&_pre]:min-w-max"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </figure>
  );
}
