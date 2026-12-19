import type { ReactNode } from "react";
import { Link } from "react-router";
import { Logo, Mascot } from "@/components/brand";
import { ChipStack } from "@/components/graphics";

/** Split screen: the form on a white sheet, and a plum panel with the blueprint grid and the mascot. */
export function AuthLayout({ title, subtitle, children, footer }: { title: string; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="grid min-h-svh bg-lavender p-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-3 lg:p-3">
      <div className="flex flex-col bg-paper px-6 py-8 sm:px-10">
        <Link className="w-max" to="/">
          <Logo />
        </Link>
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-12">
          <h1 className="font-medium text-4xl tracking-[-0.04em]">{title}</h1>
          {subtitle && <p className="mt-3 text-muted-foreground text-sm leading-relaxed">{subtitle}</p>}
          <div className="mt-8">{children}</div>
          {footer && <div className="mt-6 text-muted-foreground text-sm">{footer}</div>}
        </div>
        <p className="caption text-muted-foreground">Open source · Apache-2.0 · non-custodial</p>
      </div>
      <div className="dark relative hidden flex-col overflow-hidden bg-plum p-10 text-foreground lg:flex xl:p-14">
        <span aria-hidden className="blueprint absolute inset-x-10 top-28 bottom-40 [mask-image:radial-gradient(ellipse_at_center,black_40%,transparent_75%)] xl:inset-x-14" />
        <div className="relative flex items-start justify-between">
          <Logo className="text-base" tone="volt" />
          <span className="caption text-foreground/60">Settlement · USDC on Solana</span>
        </div>
        <div className="relative flex flex-1 items-end justify-center gap-2 py-10">
          <Mascot body="volt" className="w-48 animate-bob xl:w-56" pose="wave" />
          <ChipStack className="w-40 xl:w-48" />
        </div>
        <div className="relative grid grid-cols-[auto_1fr] gap-6 bg-volt p-6 text-plum">
          <span className="caption pt-1 font-medium text-plum/70">How it pays</span>
          <p className="text-balance text-lg leading-snug tracking-tight">
            Usage billing that settles in seconds. Your customers approve once; renewals, overage and top-ups land straight in your wallet.
          </p>
        </div>
      </div>
    </div>
  );
}
