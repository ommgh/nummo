import type React from "react";
import { cn } from "@/lib/utils";

export const PALETTE = {
  plum: "#550636",
  plumDeep: "#30021e",
  berry: "#78385d",
  volt: "#e1ff45",
  lavender: "#a695ff",
  lavenderLight: "#dbd4fe",
  lavenderPale: "#f2f0fe",
  lavenderMid: "#9070d3",
  lavenderDark: "#754cb2",
  mist: "#5d95f6",
  ink: "#232905",
  paper: "#ffffff",
} as const;

/**
 * A four-point spark with concave sides, centred on (cx, cy). `k` sets how far
 * the waist pulls in: smaller is sharper.
 */
export function sparkPath(cx: number, cy: number, r: number, k = 0.16) {
  const w = r * k;
  return [
    `M${cx},${cy - r}`,
    `Q${cx + w},${cy - w} ${cx + r},${cy}`,
    `Q${cx + w},${cy + w} ${cx},${cy + r}`,
    `Q${cx - w},${cy + w} ${cx - r},${cy}`,
    `Q${cx - w},${cy - w} ${cx},${cy - r}`,
    "Z",
  ].join(" ");
}

/** The nummo glyph inside the tile: an arch, the "n" of a meter, with a spark at its shoulder. */
export const GLYPH_ARCH = "M10.5 23V15.5a5.5 5.5 0 0 1 11 0V23";
export const GLYPH_SPARK = sparkPath(24.6, 7.6, 3.6, 0.2);

/**
 * The nummo mark: a plum tile carrying a volt arch and spark. `tone` swaps the
 * tile and glyph colours for use on plum or volt grounds.
 */
export function LogoMark({ className, tone = "plum", ...props }: React.ComponentProps<"svg"> & { tone?: "plum" | "volt" | "white" }) {
  const tile = tone === "volt" ? PALETTE.volt : tone === "white" ? PALETTE.paper : PALETTE.plum;
  const glyph = tone === "plum" ? PALETTE.volt : PALETTE.plum;
  return (
    <svg aria-hidden="true" className={cn("size-6", className)} fill="none" viewBox="0 0 32 32" {...props}>
      <rect fill={tile} height="30" rx="8" width="30" x="1" y="1" />
      <path d={GLYPH_ARCH} stroke={glyph} strokeLinecap="round" strokeWidth="4" />
      <path d={GLYPH_SPARK} fill={glyph} />
    </svg>
  );
}

/** Mark plus wordmark. The wordmark is Archivo, bold and wide. */
export function Logo({ className, tone = "plum" }: { className?: string; tone?: "plum" | "volt" | "white" }) {
  return (
    <span className={cn("inline-flex items-center gap-[0.32em] font-bold font-sans font-wide text-[1.4rem] leading-none tracking-[-0.045em]", className)}>
      <LogoMark className="size-[1.15em]" tone={tone} />
      nummo
    </span>
  );
}

type Pose = "wave" | "coin" | "point" | "sit";

/**
 * The mascot: the mark's tile come to life, with lavender limbs. Poses match
 * the guide's: waving, carrying a coin, pointing, sitting on a coin stack.
 */
export function Mascot({ className, pose = "wave", body = "plum" }: { className?: string; pose?: Pose; body?: "plum" | "volt" }) {
  const P = PALETTE;
  // On plum grounds the body turns volt and the features plum, so it never disappears.
  const fill = body === "plum" ? P.plum : P.volt;
  const feature = body === "plum" ? P.volt : P.plum;
  const pupil = body === "plum" ? P.ink : P.paper;
  const sclera = body === "plum" ? P.paper : P.plum;
  const limb = { stroke: P.lavender, strokeWidth: 9, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, fill: "none" };
  return (
    <svg aria-hidden className={cn("h-auto w-40", className)} fill="none" viewBox="0 0 200 200">
      {/* Legs. */}
      {pose === "sit" ? (
        <>
          <path d="M78 148 q-6 22 -26 24" {...limb} />
          <path d="M122 148 q6 22 26 24" {...limb} />
        </>
      ) : (
        <>
          <path d="M82 150 v28 h-12" {...limb} />
          <path d="M118 150 v28 h12" {...limb} />
        </>
      )}
      {/* Arms, behind the body. */}
      {pose === "wave" && (
        <>
          <path d="M46 104 q-18 -6 -22 -34" {...limb} />
          <path d="M154 108 q18 8 22 30" {...limb} />
        </>
      )}
      {pose === "coin" && (
        <>
          <path d="M46 104 q-14 10 -8 30" {...limb} />
          <path d="M154 104 q20 4 24 22" {...limb} />
        </>
      )}
      {pose === "point" && (
        <>
          <path d="M46 108 q-16 10 -12 30" {...limb} />
          <path d="M154 96 q22 -6 36 -26" {...limb} />
        </>
      )}
      {pose === "sit" && (
        <>
          <path d="M46 104 q-20 4 -22 24" {...limb} />
          <path d="M154 104 q20 4 22 24" {...limb} />
        </>
      )}
      {/* Body: the tile. */}
      <rect fill={fill} height="116" rx="30" width="116" x="42" y="40" />
      {/* Face: the arch as a brow line, eyes beneath, a small smile. */}
      <path d="M72 86 a28 24 0 0 1 56 0" stroke={feature} strokeLinecap="round" strokeWidth="9" />
      <ellipse cx="86" cy="100" fill={sclera} rx="9" ry="11" />
      <ellipse cx="114" cy="100" fill={sclera} rx="9" ry="11" />
      <circle cx="88" cy="103" fill={pupil} r="4.5" />
      <circle cx="116" cy="103" fill={pupil} r="4.5" />
      <path d="M90 124 q10 8 20 0" stroke={feature} strokeLinecap="round" strokeWidth="5" />
      <path d={sparkPath(140, 56, 11, 0.2)} fill={feature} />
      {pose === "coin" && (
        <g>
          <ellipse cx="180" cy="134" fill={P.lavenderDark} rx="18" ry="18" />
          <ellipse cx="176" cy="132" fill={P.lavenderLight} rx="17" ry="17" />
          <path d={sparkPath(176, 132, 9)} fill={P.volt} />
        </g>
      )}
      {pose === "wave" && <path d={sparkPath(22, 52, 7)} fill={P.volt} />}
      {pose === "sit" && (
        <g>
          <ellipse cx="100" cy="190" fill={P.lavenderDark} rx="56" ry="9" />
          <ellipse cx="100" cy="184" fill={P.lavenderLight} rx="56" ry="9" />
        </g>
      )}
    </svg>
  );
}

export function FullPageSpinner() {
  return (
    <div className="grid min-h-svh place-items-center">
      <LogoMark className="size-9 animate-bob" />
    </div>
  );
}
