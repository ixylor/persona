import { ArrowDown, Plus } from 'lucide-react';
import { siFastapi, siReact } from 'simple-icons';
import { BrandIcon } from '@/components/brand-icon';
import { HEAD_PATH, LogoMark } from '@/components/logo';
import { ProviderLogo, providerLogos } from '@/components/logos';

const providers = [
  { name: 'Anam' as const, detail: 'Anam JS SDK · custom LLM', y: 30, live: true },
  { name: 'Tavus' as const, detail: 'Daily WebRTC · PAL', y: 130, live: true },
  { name: 'Next provider', detail: 'Coming next', y: 230, live: false },
  { name: 'Next provider', detail: 'Coming next', y: 330, live: false },
];
const apps = [
  { name: 'Your FastAPI server', detail: 'pip install ixylor-persona', y: 110, icon: siFastapi },
  { name: 'Your React app', detail: 'npm i @ixylor/persona-react', y: 250, icon: siReact },
];
const hub = { x: 390, y: 120, w: 220, h: 200 };
const hubIn = { x: hub.x, y: hub.y + hub.h / 2 };
const hubOut = { x: hub.x + hub.w, y: hub.y + hub.h / 2 };

function curve(x1: number, y1: number, x2: number, y2: number) {
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
}

/**
 * Animated diagram: provider SDKs flow into one Ixylor Persona bundle, which serves your server and
 * your React app. Dashed slots show where the next providers plug in. Packets stop moving for
 * visitors who prefer reduced motion.
 */
export function BundleDiagram() {
  return (
    <figure className="m-0">
      <svg
        viewBox="0 0 1000 430"
        className="hidden w-full md:block"
        role="img"
        aria-labelledby="bundle-title bundle-desc"
      >
        <title id="bundle-title">One SDK for every avatar provider</title>
        <desc id="bundle-desc">
          Anam and Tavus connect into Ixylor Persona today, with two open slots for the next
          providers. Ixylor Persona then serves your FastAPI server and your React app.
        </desc>

        {providers.map((p, i) => {
          const d = curve(260, p.y + 35, hubIn.x, hubIn.y);
          return (
            <g key={i}>
              <path
                d={d}
                fill="none"
                className={p.live ? 'flow-line stroke-copper' : 'stroke-border'}
                strokeWidth={p.live ? 2 : 1.5}
                strokeDasharray={p.live ? undefined : '4 6'}
              />
              {p.live ? (
                <circle r="5" className="packet fill-copper">
                  <animateMotion dur={`${2.4 + i * 0.5}s`} repeatCount="indefinite" path={d} />
                </circle>
              ) : null}
              <rect
                x="20"
                y={p.y}
                width="240"
                height="70"
                rx="14"
                className={p.live ? 'fill-card stroke-copper' : 'fill-transparent stroke-border'}
                strokeWidth={p.live ? 1.5 : 1.5}
                strokeDasharray={p.live ? undefined : '6 6'}
              />
              {p.live ? (
                <g transform={`translate(34 ${p.y + 13}) scale(0.7)`}>
                  <path d={HEAD_PATH} className="fill-ink dark:fill-skin" />
                </g>
              ) : (
                <g transform={`translate(44 ${p.y + 23})`} className="stroke-muted-foreground">
                  <path d="M12 2v20M2 12h20" strokeWidth="2.5" strokeLinecap="round" fill="none" />
                </g>
              )}
              {p.name === 'Anam' || p.name === 'Tavus' ? (
                <svg
                  x="90"
                  y={p.y + 14}
                  width="110"
                  height="20"
                  viewBox={providerLogos[p.name].viewBox}
                  preserveAspectRatio="xMinYMid meet"
                  className="fill-foreground"
                  role="img"
                  aria-label={p.name}
                >
                  <path d={providerLogos[p.name].path} />
                </svg>
              ) : (
                <text
                  x="90"
                  y={p.y + 31}
                  className="fill-muted-foreground font-display text-[17px] font-semibold"
                >
                  {p.name}
                </text>
              )}
              <text x="90" y={p.y + 52} className="fill-muted-foreground font-mono text-[12px]">
                {p.detail}
              </text>
            </g>
          );
        })}

        {apps.map((a, i) => {
          const d = curve(hubOut.x, hubOut.y, 740, a.y + 35);
          return (
            <g key={a.name}>
              <path
                d={d}
                fill="none"
                strokeWidth={2}
                className="flow-line stroke-ink dark:stroke-skin"
              />
              <circle r="5" className="packet fill-ink dark:fill-skin">
                <animateMotion dur={`${2 + i * 0.6}s`} repeatCount="indefinite" path={d} />
              </circle>
              <rect
                x="740"
                y={a.y}
                width="240"
                height="70"
                rx="14"
                className="fill-card stroke-border"
                strokeWidth="1.5"
              />
              <g transform={`translate(758 ${a.y + 22}) scale(1.1)`}>
                <path d={a.icon.path} fill={`#${a.icon.hex}`} />
              </g>
              <text
                x="798"
                y={a.y + 31}
                className="fill-foreground font-display text-[17px] font-bold"
              >
                {a.name}
              </text>
              <text x="798" y={a.y + 52} className="fill-muted-foreground font-mono text-[11.5px]">
                {a.detail}
              </text>
            </g>
          );
        })}

        <rect x={hub.x} y={hub.y} width={hub.w} height={hub.h} rx="26" className="fill-ink" />
        <rect
          x={hub.x + 8}
          y={hub.y + 8}
          width={hub.w - 16}
          height={hub.h - 16}
          rx="20"
          fill="none"
          className="stroke-ink-line"
          strokeDasharray="3 5"
        />
        <foreignObject x={hub.x} y={hub.y + 26} width={hub.w} height={hub.h - 40}>
          <div className="flex h-full flex-col items-center text-center text-ink-text">
            <LogoMark size={54} tone="dark" />
            <p className="mt-2 font-display text-[19px] leading-none font-extrabold tracking-tight">
              ixylor persona
            </p>
            <p className="mt-2 text-[12px] leading-4 text-ink-muted">
              one session API
              <br />
              failover · caps · your brain
            </p>
          </div>
        </foreignObject>
      </svg>

      <div className="space-y-3 md:hidden" aria-hidden="true">
        <div className="grid grid-cols-2 gap-2">
          {providers.map((p, i) => (
            <div
              key={i}
              className={
                p.live
                  ? 'rounded-xl border border-copper bg-card px-3 py-2.5'
                  : 'flex items-center gap-1.5 rounded-xl border border-dashed px-3 py-2.5 text-muted-foreground'
              }
            >
              {p.live ? null : <Plus className="size-3.5" />}
              {p.name === 'Anam' || p.name === 'Tavus' ? (
                <ProviderLogo name={p.name} className="h-4" />
              ) : (
                <span className="font-display text-sm font-bold">Next</span>
              )}
            </div>
          ))}
        </div>
        <ArrowDown className="mx-auto size-5 text-copper" />
        <div className="flex items-center justify-center gap-3 rounded-2xl bg-ink px-4 py-4 text-ink-text">
          <LogoMark size={36} tone="dark" />
          <span className="font-display text-lg font-extrabold">ixylor persona</span>
        </div>
        <ArrowDown className="mx-auto size-5 text-ink dark:text-skin" />
        <div className="grid grid-cols-2 gap-2 text-sm">
          <div className="flex items-center gap-2 rounded-xl border bg-card px-3 py-2.5">
            <BrandIcon name="fastapi" brand size={16} /> FastAPI
          </div>
          <div className="flex items-center gap-2 rounded-xl border bg-card px-3 py-2.5">
            <BrandIcon name="react" brand size={16} /> React
          </div>
        </div>
      </div>
    </figure>
  );
}
