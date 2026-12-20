import { BrandIcon } from '@/components/brand-icon';
import { CodeBlock } from '@/components/code-block';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { snippets } from '@/lib/snippets';

const files = [
  {
    id: 'server',
    label: 'app.py',
    side: 'backend',
    icon: 'python',
    lang: 'python',
    code: snippets.server,
  },
  {
    id: 'persona',
    label: 'personas/coach.json',
    side: 'backend',
    icon: null,
    lang: 'json',
    code: snippets.persona,
  },
  {
    id: 'react',
    label: 'Coach.tsx',
    side: 'frontend',
    icon: 'react',
    lang: 'tsx',
    code: snippets.react,
  },
  { id: 'setup', label: 'terminal', side: 'backend', icon: null, lang: 'sh', code: snippets.setup },
] as const;

/** The whole integration in four files, highlighted at build time. */
export function CodeTour() {
  return (
    <Tabs defaultValue="server" className="gap-0">
      <TabsList className="h-auto w-full justify-start gap-1 overflow-x-auto rounded-b-none rounded-t-xl border border-b-0 border-ink-line bg-ink p-1.5">
        {files.map((file) => (
          <TabsTrigger
            key={file.id}
            value={file.id}
            className="h-8 flex-none gap-1.5 rounded-md px-3 font-mono text-xs text-ink-muted data-active:bg-ink-2 data-active:text-ink-text"
          >
            {file.icon ? <BrandIcon name={file.icon} size={13} /> : null}
            {file.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {files.map((file) => (
        <TabsContent key={file.id} value={file.id}>
          <CodeBlock
            code={file.code}
            lang={file.lang}
            title={`${file.label} · ${file.side}`}
            onInk
            className="rounded-t-none"
          />
        </TabsContent>
      ))}
    </Tabs>
  );
}
