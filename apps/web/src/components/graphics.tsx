import type React from "react";
import { cn } from "@/lib/utils";
import { GLYPH_ARCH, PALETTE as P, sparkPath } from "@/components/brand";

/**
 * Illustration kit for the plum-and-volt look: isometric pictograms in three
 * lavender tones with a long plum shadow, volt sparks, and the blueprint grid
 * from the guide's cover. All plain SVG, so it stays sharp and costs nothing
 * to load.
 */

type Pt = [number, number];

const C = Math.cos(Math.PI / 6);
const S = 0.5;

/** Shades for a lit solid: top, left-front and right-front faces. */
export const LAV = { top: "#dcd2ff", left: "#a990f2", right: "#7b57c4", edge: "#f2f0fe" };
const VOLT = P.volt;
const SHADOW = P.plumDeep;

/** Isometric projection with the origin at (ox, oy). */
function iso(ox: number, oy: number) {
  return (x: number, y: number, z: number): Pt => [ox + (x - y) * C, oy + (x + y) * S - z];
}
const pts = (a: Pt[]) => a.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");

/** SVG transforms that map flat 2D drawings onto each visible face. */
function faceMatrix(face: "top" | "left" | "right", at: Pt) {
  if (face === "top") return `matrix(${C},${S},${-C},${S},${at[0]},${at[1]})`;
  if (face === "left") return `matrix(${C},${S},0,1,${at[0]},${at[1]})`;
  return `matrix(${C},${-S},0,1,${at[0]},${at[1]})`;
}

type Shade = { top: string; left: string; right: string };

/** A box at (x, y, z) sized w × d × h, with its three visible faces filled. */
function Box({ o, x, y, z, w, d, h, shade = LAV }: { o: ReturnType<typeof iso>; x: number; y: number; z: number; w: number; d: number; h: number; shade?: Shade }) {
  const top = [o(x, y, z + h), o(x + w, y, z + h), o(x + w, y + d, z + h), o(x, y + d, z + h)];
  const left = [o(x, y + d, z), o(x + w, y + d, z), o(x + w, y + d, z + h), o(x, y + d, z + h)];
  const right = [o(x + w, y, z), o(x + w, y + d, z), o(x + w, y + d, z + h), o(x + w, y, z + h)];
  return (
    <g strokeLinejoin="round">
      <polygon fill={shade.left} points={pts(left)} />
      <polygon fill={shade.right} points={pts(right)} />
      <polygon fill={shade.top} points={pts(top)} />
    </g>
  );
}

/** A long shadow cast to the right on the ground plane, like the guide's pictograms. */
function Shadow({ o, x, y, w, d, len }: { o: ReturnType<typeof iso>; x: number; y: number; w: number; d: number; len: number }) {
  const a = o(x + w, y, 0);
  const b = o(x + w, y + d, 0);
  const c = o(x, y + d, 0);
  return <polygon fill={SHADOW} opacity={0.75} points={pts([a, [a[0] + len, a[1] + len * 0.32], [b[0] + len, b[1] + len * 0.32], [c[0] + len * 0.6, c[1] + len * 0.2], c, b])} />;
}

/** One coin or chip seen in isometric view: a top ellipse on a short cylinder, edge stripes optional. */
export function IsoChip({ cx, cy, rx, h = rx * 0.28, stripes = 8, spark = true, shade = LAV }: { cx: number; cy: number; rx: number; h?: number; stripes?: number; spark?: boolean; shade?: Shade }) {
  const ry = rx * (S / C);
  const side = `M${cx - rx},${cy} v${h} a${rx},${ry} 0 0 0 ${2 * rx},0 v${-h} Z`;
  const marks: React.ReactNode[] = [];
  for (let i = 0; i < stripes; i++) {
    // Stripes on the visible half of the edge, evenly spaced in angle.
    const t0 = Math.PI * ((i + 0.25) / stripes);
    const t1 = Math.PI * ((i + 0.6) / stripes);
    if (i % 2) continue;
    const p = (t: number): Pt => [cx - rx * Math.cos(t), cy + ry * Math.sin(t)];
    const [a, b] = [p(t0), p(t1)];
    marks.push(<polygon fill={shade.top} key={i} opacity={0.9} points={pts([a, b, [b[0], b[1] + h], [a[0], a[1] + h]])} />);
  }
  return (
    <g>
      <path d={side} fill={shade.right} />
      {marks}
      <ellipse cx={cx} cy={cy} fill={shade.top} rx={rx} ry={ry} />
      {stripes > 0 && <ellipse cx={cx} cy={cy} fill="none" rx={rx * 0.72} ry={ry * 0.72} stroke={shade.left} strokeWidth={Math.max(1.5, rx * 0.05)} />}
      {spark && <path d={sparkPath(0, 0, rx * 0.46, 0.2)} fill={VOLT} transform={`translate(${cx},${cy}) scale(1,${ry / rx})`} />}
    </g>
  );
}

/** A coin on edge, tumbling: used for coins in flight around the hero and CTA. */
export function FlyingCoin({ cx, cy, r, angle = -24, className }: { cx: number; cy: number; r: number; angle?: number; className?: string }) {
  return (
    <g className={className} transform={`rotate(${angle} ${cx} ${cy})`}>
      <ellipse cx={cx + r * 0.16} cy={cy} fill={LAV.right} rx={r * 0.42} ry={r} />
      <ellipse cx={cx} cy={cy} fill={LAV.top} rx={r * 0.38} ry={r * 0.96} />
      <path d={sparkPath(0, 0, r * 0.5, 0.2)} fill={VOLT} transform={`translate(${cx},${cy}) scale(0.4,1)`} />
    </g>
  );
}

// ---------------------------------------------------------------- pictograms

/** A stack of chips with a spark on top: credits and balances. */
export function ChipStack({ className, count = 3 }: { className?: string; count?: number }) {
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" viewBox="0 0 240 220">
      <polygon fill={SHADOW} opacity={0.75} points="150,150 240,190 240,220 140,220 60,180" />
      {Array.from({ length: count }, (_, i) => (
        <IsoChip cx={110} cy={150 - i * 26} h={24} key={i} rx={78} spark={i === count - 1} />
      ))}
    </svg>
  );
}

/** A classical vault: steps, four columns, a pediment and a spark in the gable. Where money settles. */
export function Vault({ className }: { className?: string }) {
  const o = iso(120, 140);
  const W = 120;
  const D = 70;
  const cols = [10, 38, 74, 102];
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" viewBox="0 0 260 270">
      <Shadow d={D + 20} len={70} o={o} w={W + 20} x={-10} y={-10} />
      <Box d={D + 20} h={8} o={o} w={W + 20} x={-10} y={-10} z={0} />
      <Box d={D + 10} h={8} o={o} w={W + 10} x={-5} y={-5} z={8} />
      <Box d={D} h={6} o={o} w={W} x={0} y={0} z={16} />
      {/* Back wall and door, then the colonnade in front of it. */}
      <Box d={D - 20} h={58} o={o} w={W - 24} x={8} y={10} z={22} shade={{ top: LAV.top, left: LAV.left, right: "#6a48b0" }} />
      <g transform={faceMatrix("right", o(W - 16, D - 10, 22))}>
        <path d="M14 0 v-34 a12 12 0 0 1 24 0 v34 Z" fill={SHADOW} />
        <path d="M18 0 v-30 a8 8 0 0 1 16 0 v30" stroke="#a990f2" strokeWidth="1.5" />
      </g>
      {cols.map((y) => (
        <Box d={8} h={54} key={`c${y}`} o={o} w={8} x={W - 10} y={y - 4} z={22} />
      ))}
      <Box d={D} h={10} o={o} w={W} x={0} y={0} z={76} />
      {/* Pediment: a triangular prism along x. */}
      <polygon fill={LAV.left} points={pts([o(0, D, 86), o(W, D, 86), o(W, D / 2, 110), o(0, D / 2, 110)])} />
      <polygon fill={LAV.top} points={pts([o(0, 0, 86), o(W, 0, 86), o(W, D / 2, 110), o(0, D / 2, 110)])} />
      <polygon fill={LAV.right} points={pts([o(W, 0, 86), o(W, D, 86), o(W, D / 2, 110)])} />
      <g transform={faceMatrix("right", o(W, D / 2, 96))}>
        <circle cx="0" cy="0" fill={SHADOW} r="8" />
        <path d={sparkPath(0, 0, 6, 0.2)} fill={VOLT} />
      </g>
    </svg>
  );
}

/** A wallet standing on its edge with a coin dropping in: where a customer approves. */
export function Wallet({ className }: { className?: string }) {
  const o = iso(84, 150);
  const W = 130;
  const D = 34;
  const H = 96;
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" viewBox="0 0 260 270">
      <Shadow d={D} len={64} o={o} w={W} x={0} y={0} />
      <Box d={D} h={H} o={o} w={W} x={0} y={0} z={0} />
      {/* Flap and clasp drawn on the front face. */}
      <g transform={faceMatrix("left", o(0, D, H))}>
        <path d={`M${W * 0.45} 0 H${W} V52 H${W * 0.62} a16 16 0 0 1 -16 -16 V0 Z`} fill={LAV.right} transform="translate(0,4)" />
        <circle cx={W * 0.62} cy="38" fill={LAV.top} r="9" />
        <path d={sparkPath(W * 0.62, 38, 6.5, 0.2)} fill={P.plum} />
        <rect fill={LAV.edge} height="3" opacity="0.6" rx="1.5" width={W * 0.3} x="12" y="16" />
      </g>
      <IsoChip cx={o(W / 2, D / 2, H)[0]} cy={o(W / 2, D / 2, H)[1] - 58} h={10} rx={30} stripes={6} />
      <path d={sparkPath(214, 40, 9)} fill={VOLT} />
      <path d={sparkPath(194, 64, 5)} fill={VOLT} />
    </svg>
  );
}

/** A metering block: a box with a dial on its face and a tally on top. */
export function Meter({ className }: { className?: string }) {
  const o = iso(112, 150);
  const W = 100;
  const D = 100;
  const H = 92;
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" viewBox="0 0 260 270">
      <Shadow d={D} len={70} o={o} w={W} x={0} y={0} />
      <Box d={D} h={H} o={o} w={W} x={0} y={0} z={0} />
      <g transform={faceMatrix("left", o(0, D, H))}>
        <rect fill={P.plumDeep} height="56" rx="10" width="76" x="12" y="14" />
        <path d="M24 58 a26 26 0 0 1 52 0" stroke={LAV.left} strokeLinecap="round" strokeWidth="5" />
        <path d="M24 58 a26 26 0 0 1 34 -24.6" stroke={VOLT} strokeLinecap="round" strokeWidth="5" />
        <path d="M50 58 L62 38" stroke={P.paper} strokeLinecap="round" strokeWidth="3" />
        <circle cx="50" cy="58" fill={P.paper} r="4" />
      </g>
      <g transform={faceMatrix("right", o(W, D, H))}>
        {[0, 1, 2, 3].map((i) => (
          <rect fill={i < 3 ? LAV.top : VOLT} height="8" key={i} opacity={i < 3 ? 0.55 : 1} rx="2" width={14} x={18 + i * 18} y="66" />
        ))}
        <rect fill={LAV.left} height="4" opacity="0.8" rx="2" width="64" x="18" y="24" />
        <rect fill={LAV.left} height="4" opacity="0.8" rx="2" width="40" x="18" y="36" />
      </g>
      {[0, 1].map((i) => (
        <IsoChip cx={o(W / 2, D / 2, H)[0]} cy={o(W / 2, D / 2, H)[1] - i * 12} h={11} key={i} rx={34} spark={i === 1} stripes={6} />
      ))}
    </svg>
  );
}

// ---------------------------------------------------------------- compositions

/**
 * The hero: the guide's cover. The mark drawn in outline on a blueprint grid,
 * with corner ticks, coins in flight and a chip stack landing.
 */
export function HeroArt({ className }: { className?: string }) {
  const gx = 40;
  const gy = 40;
  const gw = 520;
  const gh = 400;
  const step = 26;
  const lines: React.ReactNode[] = [];
  for (let x = gx; x <= gx + gw; x += step) lines.push(<line key={`x${x}`} x1={x} x2={x} y1={gy} y2={gy + gh} />);
  for (let y = gy; y <= gy + gh; y += step) lines.push(<line key={`y${y}`} x1={gx} x2={gx + gw} y1={y} y2={y} />);
  // The mark, scaled from its 32-unit box into the grid.
  const s = 9.1;
  const mx = gx + gw / 2 - 16 * s;
  const my = gy + gh / 2 - 16 * s;
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" viewBox="0 0 600 480">
      <g stroke="rgb(255 255 255 / 0.2)" strokeWidth="1">{lines}</g>
      <g fill="none" stroke="rgb(255 255 255 / 0.45)" strokeDasharray="4 5">
        <line x1="0" x2="600" y1={gy} y2={gy} />
        <line x1={gx} x2={gx} y1="0" y2="480" />
      </g>
      <rect fill="none" height="14" stroke="rgb(255 255 255 / 0.7)" width="14" x={gx - 14} y={gy - 14} />
      <rect fill="none" height="14" stroke="rgb(255 255 255 / 0.7)" width="14" x={gx + gw} y={gy + gh} />
      <g transform={`translate(${mx} ${my}) scale(${s})`}>
        <rect fill={P.plum} height="30" rx="8" stroke={P.paper} strokeWidth={1.6 / s} width="30" x="1" y="1" />
        <path d={GLYPH_ARCH} stroke={P.paper} strokeLinecap="round" strokeWidth="4" />
        <path d={GLYPH_ARCH} stroke={P.plum} strokeLinecap="round" strokeWidth={4 - 3.2 / s} />
        <path d={sparkPath(24.6, 7.6, 3.6, 0.2)} fill={P.volt} />
      </g>
      <g className="animate-float">
        <FlyingCoin angle={-28} cx={104} cy={118} r={34} />
      </g>
      <g className="animate-float [animation-delay:-2s]">
        <FlyingCoin angle={22} cx={520} cy={96} r={24} />
      </g>
      <g className="animate-float [animation-delay:-4s]">
        <FlyingCoin angle={-12} cx={86} cy={380} r={20} />
      </g>
      <path d={sparkPath(548, 186, 9)} fill={P.volt} />
      <path d={sparkPath(150, 60, 6)} fill={P.volt} />
      <g transform="translate(420 300) scale(0.72)">
        <polygon fill={SHADOW} opacity={0.75} points="150,150 260,200 260,240 140,240 60,180" />
        {[0, 1, 2].map((i) => (
          <IsoChip cx={110} cy={150 - i * 26} h={24} key={i} rx={78} spark={i === 2} />
        ))}
      </g>
    </svg>
  );
}

/** The closing call to action: coins arcing across a lavender field. */
export function ConvergeArt({ className }: { className?: string }) {
  return (
    <svg aria-hidden className={cn("h-auto w-full", className)} fill="none" preserveAspectRatio="xMidYMid slice" viewBox="0 0 1200 300">
      <path d="M-20 260 Q600 -40 1220 260" stroke="rgb(85 6 54 / 0.25)" strokeDasharray="5 7" />
      {[
        [140, 210, 26, -30],
        [330, 120, 20, -18],
        [870, 120, 20, 18],
        [1060, 210, 26, 30],
      ].map(([x, y, r, a], i) => (
        <g className="animate-float" key={i} style={{ animationDelay: `${-i * 1.4}s` }}>
          <FlyingCoin angle={a} cx={x!} cy={y!} r={r!} />
        </g>
      ))}
      <path d={sparkPath(600, 90, 14)} fill={P.plum} />
      <path d={sparkPath(470, 70, 7)} fill={P.plum} />
      <path d={sparkPath(735, 66, 7)} fill={P.plum} />
    </svg>
  );
}

/** A small decorative glyph for empty states and cards: a chip stack. */
export function CoinGlyph({ className }: { className?: string }) {
  return (
    <svg aria-hidden className={cn("size-12", className)} fill="none" viewBox="0 0 64 64">
      {[0, 1, 2].map((i) => (
        <IsoChip cx={32} cy={42 - i * 9} h={8} key={i} rx={22} spark={i === 2} stripes={6} />
      ))}
    </svg>
  );
}
