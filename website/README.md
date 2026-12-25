# Ixylor Persona website

The project site and guide, built with Next.js, Tailwind CSS, shadcn/ui and MDX. Every page is
statically prerendered.

## Local development

From the repository root:

```sh
npm install
npm run dev -w ixylor-persona-website
```

Open <http://localhost:3001>. Add `-- -H 0.0.0.0` to reach it from other devices on your network.
To check a production build, run `npm run build -w ixylor-persona-website`.

## Where things live

| Path                                 | What it holds                                                           |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `app/page.tsx`                       | Landing page                                                            |
| `app/docs/<slug>/page.mdx`           | Guide pages, one folder per page                                        |
| `app/docs/runtime-personas/page.mdx` | Customer endpoints, pre-flight checks and Tavus PAL reuse.              |
| `lib/site.ts`                        | Links, version and the guide's navigation order                         |
| `lib/snippets.ts`                    | Code shown on the landing page                                          |
| `lib/code-themes.ts`                 | Code colours for light and dark                                         |
| `lib/rehype-docs.mjs`                | Builds each guide page's contents list and labels its tables for phones |
| `components/logo.tsx`                | The logo mark and wordmark                                              |
| `components/call-demo.tsx`           | The hero call, and the voice line that is its timeline                  |
| `components/call-map.tsx`            | The drawing of who talks to whom during a call                          |
| `components/person-switch.tsx`       | Choose a persona, or change its provider during the call                |
| `components/llm-demo.tsx`            | Break an LLM and see the next one answer                                |
| `components/call-events.tsx`         | The events of a call, and the code that hears them                      |
| `components/failover-lanes.tsx`      | The next provider, and rejoining after a lost connection                |
| `lib/features.ts`                    | The full list of features and their guides. Update it with each release |
| `public/illustrations/`              | Drawings for the guide pages, made for this site                        |
| `public/video/`                      | Short muted loops recorded from real sessions through the example app   |

To add a guide page, create `app/docs/<slug>/page.mdx` and add it to `docsNav` in `lib/site.ts`.
Code fences are highlighted at build time; give them a title with ` ```python title="app.py" `.

## Design

Mostly white, with one accent. The tokens are at the top of `app/globals.css`.

- **Blue** (`live`) marks what is live: the avatar speaking, or the provider or LLM that answers. It is also the colour of links in the guide.
- **Red** (`trouble`) is only text for something that failed. Everything else is ink and grey.
- Sections are white or light grey (`bg-muted`), with thin lines in place of boxes.
- Type is Red Hat Display for headings, Red Hat Text for reading and Red Hat Mono for code.
- Buttons are round because they are call controls. Code and tables are not.
- Light and dark follow the visitor's system setting.

## Deploy on Vercel

1. Import the repository as a Vercel project.
2. Set **Root Directory** to `website`.
3. Keep the **Next.js** framework preset and the default install and build commands.

The website needs no environment variables.
