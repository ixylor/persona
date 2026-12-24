'use client';

import { useRef, type ComponentProps } from 'react';
import { CopyButton } from '@/components/copy-button';

/**
 * `<pre>` for MDX code fences: adds a copy button that copies the rendered code. The button is
 * placed against the figure, so it sits in the title bar when the fence has a title.
 */
export function MdxPre(props: ComponentProps<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <>
      <pre
        ref={ref}
        {...props}
        className="overflow-x-auto py-4 font-mono text-[0.875rem] leading-6 [&>code]:grid [&>code]:min-w-max"
      />
      <CopyButton
        label="code"
        getText={() => ref.current?.innerText ?? ''}
        className="absolute top-1 right-1 bg-code"
      />
    </>
  );
}
