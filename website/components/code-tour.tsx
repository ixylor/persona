import { CodeBlock } from '@/components/code-block';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { snippets } from '@/lib/snippets';

const files = [
  { id: 'server', label: 'app.py', side: 'backend', lang: 'python', code: snippets.server },
  { id: 'persona', label: 'persona.py', side: 'backend', lang: 'python', code: snippets.persona },
  { id: 'react', label: 'Coach.tsx', side: 'frontend', lang: 'tsx', code: snippets.react },
  { id: 'setup', label: 'Terminal', side: 'backend', lang: 'sh', code: snippets.setup },
] as const;

/** The whole integration, highlighted at build time. Sits on the ink field. */
export function CodeTour() {
  return (
    <Tabs defaultValue="server" className="min-w-0 gap-4">
      <TabsList className="h-auto max-w-full justify-start overflow-x-auto rounded-full bg-muted p-1 group-data-horizontal/tabs:h-auto">
        {files.map((file) => (
          <TabsTrigger
            key={file.id}
            value={file.id}
            className="h-10 flex-none rounded-full px-4 text-[0.9375rem] font-bold text-muted-foreground hover:text-white data-active:bg-pink data-active:text-ink dark:data-active:border-transparent dark:data-active:bg-pink dark:data-active:text-ink"
          >
            {file.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {files.map((file) => (
        <TabsContent key={file.id} value={file.id} className="min-w-0">
          <CodeBlock code={file.code} lang={file.lang} title={`${file.label}, ${file.side}`} />
        </TabsContent>
      ))}
    </Tabs>
  );
}
