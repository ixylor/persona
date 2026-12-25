import { HEAD_PATH } from '@/components/logo';
import { providerLogos, type ProviderLogoName } from '@/components/logos';

const voice = [10, 26, 44, 30, 58, 36, 20, 48, 64, 40, 24, 52, 34, 16, 42, 60, 32, 18, 38, 22, 10];

/** A stretch of the voice line, centred on `y`. */
function Voice({ x, y, step }: { x: number; y: number; step: number }) {
  return voice.map((height, i) => (
    <rect
      key={i}
      x={x + i * step}
      y={y - height / 2}
      width="5"
      height={height}
      className="fill-live"
    />
  ));
}

/** The same line running down the side, for the stacked drawing on small screens. */
function VoiceRail({ x, from, to }: { x: number; from: number; to: number }) {
  const count = Math.floor((to - from) / 13);
  return Array.from({ length: count }, (_, i) => {
    const width = Math.round((voice[i % voice.length] ?? 20) * 0.5);
    return (
      <rect
        key={i}
        x={x - width / 2}
        y={from + i * 13}
        width={width}
        height="5"
        className="fill-live"
      />
    );
  });
}

function StepNumber({ x, y, n }: { x: number; y: number; n: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r="17" className="fill-foreground" />
      <text
        x={x}
        y={y + 6}
        textAnchor="middle"
        className="fill-background font-display text-[18px] font-semibold"
      >
        {n}
      </text>
    </g>
  );
}

function Wordmark({ name, x, y, h }: { name: ProviderLogoName; x: number; y: number; h: number }) {
  const logo = providerLogos[name];
  return (
    <svg
      x={x}
      y={y}
      height={h}
      width={h * 5}
      viewBox={logo.viewBox}
      preserveAspectRatio="xMinYMid meet"
      className="fill-foreground"
    >
      <path d={logo.path} />
    </svg>
  );
}

/** The browser: a window with the avatar's face on the call. */
function AppNode({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="320" height="260" rx="14" className="fill-card stroke-border" />
      <circle cx="22" cy="20" r="5" className="fill-border" />
      <circle cx="40" cy="20" r="5" className="fill-border" />
      <circle cx="58" cy="20" r="5" className="fill-border" />
      <clipPath id={`tile-${x}-${y}`}>
        <rect x="14" y="40" width="292" height="152" rx="8" />
      </clipPath>
      <g clipPath={`url(#tile-${x}-${y})`}>
        <rect x="14" y="40" width="292" height="152" className="fill-fill" />
        <path d={HEAD_PATH} transform="translate(70 46) scale(2.5)" className="fill-foreground" />
        <path
          d="M212 150q10 10 0 22M224 140q19 20 0 42M236 130q28 30 0 62"
          className="stroke-live"
          strokeWidth="6"
          strokeLinecap="round"
          fill="none"
        />
      </g>
      <text x="16" y="222" className="fill-foreground font-display text-[20px] font-semibold">
        Your web app
      </text>
      <text x="16" y="244" className="fill-muted-foreground text-[15px]">
        React room, or your own UI
      </text>
    </g>
  );
}

function ProviderNode({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="320" height="150" rx="14" className="fill-card stroke-border" />
      <text x="24" y="42" className="fill-foreground font-display text-[20px] font-semibold">
        Avatar provider
      </text>
      <text x="24" y="65" className="fill-muted-foreground text-[15px]">
        Hears, speaks and draws the face
      </text>
      <Wordmark name="Anam" x={24} y={92} h={30} />
      <Wordmark name="Tavus" x={146} y={94} h={26} />
    </g>
  );
}

function ServerNode({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="320" height="170" rx="14" className="fill-card stroke-border" />
      <g transform="translate(24 24) scale(1.1)" className="fill-foreground">
        <path d="M4 3h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm2 3v2h3V6zM4 13h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2zm2 3v2h3v-2z" />
      </g>
      <text x="62" y="43" className="fill-foreground font-display text-[20px] font-semibold">
        Your server
      </text>
      <text x="24" y="76" className="fill-muted-foreground text-[15px]">
        Holds the keys, the limits and the history
      </text>
      <rect x="16" y="94" width="288" height="60" rx="8" className="fill-fill" />
      <text x="30" y="119" className="fill-foreground text-[16px] font-semibold">
        Your LLM writes each reply
      </text>
      <text x="30" y="140" className="fill-muted-foreground text-[15px]">
        Your code, or a built-in LLM
      </text>
    </g>
  );
}

const label = 'fill-foreground text-[16px] font-semibold';
const line = 'fill-none stroke-foreground';

/**
 * Who talks to whom during a call. The numbers match the three steps under it, which say the same
 * in words, so the drawing itself is one labelled image.
 */
export function CallMap() {
  const title =
    'Your web app starts the call through your server, talks to the avatar provider directly, and the provider asks your server for each reply.';
  return (
    <figure className="m-0">
      <svg viewBox="0 0 1160 400" className="hidden w-full lg:block" role="img" aria-label={title}>
        <AppNode x={0} y={40} />
        <ProviderNode x={840} y={0} />
        <ServerNode x={840} y={230} />

        <Voice x={345} y={95} step={23.5} />
        <StepNumber x={580} y={36} n={2} />
        <text x={580} y={158} textAnchor="middle" className={label}>
          Video, sound and mic go direct
        </text>

        <path d="M336 262H824" strokeWidth="1.5" className={line} />
        <path d="M812 253l13 9-13 9" strokeWidth="1.5" className={line} />
        <StepNumber x={580} y={262} n={1} />
        <text x={580} y={306} textAnchor="middle" className={label}>
          Start, heartbeat, end
        </text>

        <path d="M900 162V218" strokeWidth="1.5" className={line} />
        <path d="M891 206l9 13 9-13" strokeWidth="1.5" className={line} />
        <StepNumber x={940} y={190} n={3} />
        <text x={968} y={196} className={label}>
          Asks for each reply
        </text>
      </svg>

      <svg
        viewBox="0 0 364 806"
        className="mx-auto w-full max-w-[24rem] lg:hidden"
        role="img"
        aria-label={title}
      >
        <VoiceRail x={346} from={56} to={700} />
        <AppNode x={0} y={0} />

        <path d="M34 270V338" strokeWidth="1.5" className={line} />
        <path d="M25 326l9 13 9-13" strokeWidth="1.5" className={line} />
        <StepNumber x={76} y={304} n={1} />
        <text x={104} y={310} className={label}>
          Start, heartbeat, end
        </text>

        <ServerNode x={0} y={350} />

        <path d="M34 600V532" strokeWidth="1.5" className={line} />
        <path d="M25 544l9-13 9 13" strokeWidth="1.5" className={line} />
        <StepNumber x={76} y={566} n={3} />
        <text x={104} y={572} className={label}>
          Asks for each reply
        </text>

        <ProviderNode x={0} y={612} />

        <StepNumber x={18} y={786} n={2} />
        <text x={46} y={792} className={label}>
          Video, sound and mic go direct
        </text>
      </svg>
    </figure>
  );
}
