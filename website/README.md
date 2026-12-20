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

| Path                                 | What it holds                                                         |
| ------------------------------------ | --------------------------------------------------------------------- |
| `app/page.tsx`                       | Landing page                                                          |
| `app/docs/<slug>/page.mdx`           | Guide pages, one folder per page                                      |
| `app/docs/runtime-personas/page.mdx` | Customer endpoints, pre-flight checks and Tavus PAL reuse.            |
| `lib/site.ts`                        | Links, version and the guide's navigation order                       |
| `lib/snippets.ts`                    | Code shown on the landing page                                        |
| `components/logo.tsx`                | The logo mark and wordmark                                            |
| `components/hero-call.tsx`           | The hero call that fails over from Anam to Tavus                      |
| `components/bundle-diagram.tsx`      | The providers-to-one-API diagram                                      |
| `public/video/`                      | Short muted loops recorded from real sessions through the example app |

To add a guide page, create `app/docs/<slug>/page.mdx` and add it to `docsNav` in `lib/site.ts`.
Code fences are highlighted at build time; give them a title with ` ```python title="app.py" `.

## Deploy on Vercel

1. Import the repository as a Vercel project.
2. Set **Root Directory** to `website`.
3. Keep the **Next.js** framework preset and the default install and build commands.

The website needs no environment variables.
