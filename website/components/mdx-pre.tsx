'use client';

import { useRef, type ComponentProps } from 'react';
import { CopyButton } from '@/components/copy-button';

/** `<pre>` for MDX code fences: adds a copy button that copies the rendered code. */
export function MdxPre(props: ComponentProps<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="group/pre relative">
      <pre
        ref={ref}
        {...props}
        className="overflow-x-auto py-4 font-mono text-[0.8125rem] leading-6 [&>code]:grid [&>code]:min-w-max"
      />
      <CopyButton
        label="code"
        getText={() => ref.current?.innerText ?? ''}
        className="absolute top-2 right-2 bg-code/90 opacity-100 backdrop-blur md:opacity-0 md:group-hover/pre:opacity-100 md:focus-visible:opacity-100"
      />
    </div>
  );
}
