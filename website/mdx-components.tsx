import type { MDXComponents } from 'mdx/types';
import Link from 'next/link';
import type { ComponentProps } from 'react';
import { Callout } from '@/components/callout';
import { DocsToc } from '@/components/docs-toc';
import { MdxPre } from '@/components/mdx-pre';
import { InNode, InPython, ServerCode, ServerName } from '@/components/server-code';
import { SideBadge } from '@/components/side-badge';

function Anchor({ href = '', ...props }: ComponentProps<'a'>) {
  if (href.startsWith('/') || href.startsWith('#')) return <Link href={href} {...props} />;
  return <a href={href} target="_blank" rel="noreferrer" {...props} />;
}

const components: MDXComponents = {
  a: Anchor,
  pre: MdxPre,
  table: (props) => (
    <div className="docs-table">
      <table {...props} />
    </div>
  ),
  Callout,
  DocsToc,
  InNode,
  InPython,
  ServerCode,
  ServerName,
  SideBadge,
};

/** Components MDX pages render with (required by @next/mdx in the App Router). */
export function useMDXComponents(): MDXComponents {
  return components;
}
