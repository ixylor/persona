import { codeToHtml } from 'shiki';
import { codeThemes } from '@/lib/code-themes';

/** Languages the site highlights. */
export type CodeLang = 'python' | 'tsx' | 'ts' | 'json' | 'sh' | 'dotenv' | 'yaml';

/**
 * Highlight code at build time with dual light/dark themes. The output only carries CSS
 * variables (`--shiki-light`, `--shiki-dark`); globals.css picks one.
 */
export function highlight(code: string, lang: CodeLang): Promise<string> {
  return codeToHtml(code, {
    lang,
    themes: codeThemes,
    defaultColor: false,
    transformers: [
      {
        line(node) {
          node.properties['data-line'] = '';
        },
      },
    ],
  });
}
