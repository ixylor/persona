import type { ReactNode } from 'react';
import { ServerSwitch } from '@/components/server-switch';

/** One server example in both languages, with the switch above it. */
export function ServerCode({ children }: { children: ReactNode }) {
  return (
    <div className="server-code">
      <ServerSwitch />
      {children}
    </div>
  );
}

/** Shown to readers who chose Python, which is the default. */
export function InPython({ children }: { children: ReactNode }) {
  return <div data-for="python">{children}</div>;
}

/** Shown to readers who chose Node.js. */
export function InNode({ children }: { children: ReactNode }) {
  return <div data-for="node">{children}</div>;
}
