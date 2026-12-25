import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  ChartLineUpIcon,
  CheckIcon,
  CoinsIcon,
  CopyIcon,
  CreditCardIcon,
  CubeIcon,
  GaugeIcon,
  GithubLogoIcon,
  GlobeHemisphereWestIcon,
  HandCoinsIcon,
  LightningIcon,
  ListIcon,
  LockKeyIcon,
  PlusCircleIcon,
  ReceiptIcon,
  ShieldCheckIcon,
  StackIcon,
  TerminalWindowIcon,
  TimerIcon,
  UsersThreeIcon,
  WalletIcon,
  WebhooksLogoIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Logo, LogoMark, Mascot, sparkPath } from "@/components/brand";
import { ChipStack, ConvergeArt, HeroArt, Meter, Vault, Wallet } from "@/components/graphics";
import { cn } from "@/lib/utils";
import { CodeWindow } from "./code";

const GITHUB = "https://github.com/ommgh/nummo";
const DOCS = `${GITHUB}/tree/master/docs/guide`;

export function Landing() {
  useEffect(() => {
    document.title = "nummo · usage billing on Solana";
  }, []);
  return (
    <div className="min-h-svh overflow-x-clip bg-lavender font-sans">
      <Nav />
      <main className="mx-auto grid max-w-[88rem] gap-3 px-3 pb-3 md:gap-4 md:px-4 md:pb-4">
        <Hero />
        <BuiltOn />
        <Problem />
        <HowItWorks />
        <ThreeCalls />
        <Agents />
        <PricingModels />
        <Features />
        <Numbers />
        <Faq />
        <FinalCta />
      </main>
      <Footer />
    </div>
  );
}

// ---------------------------------------------------------------- layout helpers

/** A small spark and a caption: the system's quiet label. */
export function Eyebrow({ children, className, spark = "text-plum" }: { children: ReactNode; className?: string; spark?: string }) {
  return (
    <p className={cn("caption flex items-center gap-2 font-medium text-muted-foreground", className)}>
      <Spark className={cn("size-3", spark)} />
      {children}
    </p>
  );
}

export function Spark({ className }: { className?: string }) {
  return (
    <svg aria-hidden className={cn("size-3 shrink-0", className)} viewBox="0 0 20 20">
      <path d={sparkPath(10, 10, 10, 0.2)} fill="currentColor" />
    </svg>
  );
}

/**
 * A sheet, laid out like a page of the brand guide: a left rail holding the
 * mark and a caption at the top and the section's name at the bottom, a dashed
 * construction line, then the content.
 */
function Sheet({ children, className, id, label, meta, tone = "white" }: { children: ReactNode; className?: string; id?: string; label: string; meta: string; tone?: "white" | "haze" }) {
  return (
    <section className={cn("relative grid grid-cols-1 overflow-hidden text-foreground lg:grid-cols-[13rem_minmax(0,1fr)]", tone === "white" ? "bg-paper" : "bg-haze", className)} id={id}>
      <aside className="relative hidden flex-col justify-between p-6 lg:flex">
        <div>
          <Logo className="text-[0.95rem]" />
          <p className="caption mt-1.5 text-muted-foreground">{meta}</p>
        </div>
        <p className="caption text-muted-foreground">{label}</p>
        <span aria-hidden className="guide-y absolute inset-y-0 right-0 w-px" />
      </aside>
      <div className="min-w-0 px-5 py-14 md:px-8 md:py-20 lg:px-10">{children}</div>
    </section>
  );
}

function SectionHead({ eyebrow, title, intro, className }: { eyebrow: string; title: ReactNode; intro?: ReactNode; className?: string }) {
  return (
    <div className={cn("grid grid-cols-1 gap-6 md:grid-cols-[1fr_minmax(0,22rem)] md:items-start", className)}>
      <div>
        <Eyebrow className="lg:hidden">{eyebrow}</Eyebrow>
        <h2 className="mt-4 max-w-3xl text-balance font-medium text-[2.5rem] leading-[1.02] tracking-[-0.04em] md:text-6xl lg:mt-0">{title}</h2>
      </div>
      {intro && <p className="text-pretty text-muted-foreground text-sm leading-relaxed md:pt-2 md:text-right">{intro}</p>}
    </div>
  );
}

/** A squircle icon tile, the mark's shape at icon size. */
function IconTile({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("grid size-10 shrink-0 place-items-center rounded-[30%] [&_svg]:size-5", className)}>{children}</span>;
}

// ---------------------------------------------------------------- nav

function Nav() {
  const [open, setOpen] = useState(false);
  const links = [
    { href: "#how", label: "How it works" },
    { href: "#agents", label: "Agents" },
    { href: "#models", label: "Pricing models" },
    { href: "#features", label: "Features" },
    { href: "#faq", label: "FAQ" },
  ];
  return (
    <header className="sticky top-0 z-50 bg-lavender px-3 pt-3 pb-3 md:px-4 md:pt-4">
      <div className="mx-auto flex h-16 max-w-[86rem] items-center justify-between gap-6 bg-paper px-4 md:px-6">
        <Link aria-label="nummo home" to="/">
          <Logo />
        </Link>
        <nav className="hidden items-center gap-1 text-sm md:flex">
          {links.map((l) => (
            <a className="rounded-lg px-3 py-1.5 text-foreground/70 transition-colors hover:bg-haze hover:text-plum" href={l.href} key={l.href}>
              {l.label}
            </a>
          ))}
          <a className="rounded-lg px-3 py-1.5 text-foreground/70 transition-colors hover:bg-haze hover:text-plum" href={DOCS} rel="noopener" target="_blank">
            Docs
          </a>
        </nav>
        <div className="hidden items-center gap-2 md:flex">
          <Button asChild size="icon" variant="ghost">
            <a aria-label="GitHub" href={GITHUB} rel="noopener" target="_blank">
              <GithubLogoIcon />
            </a>
          </Button>
          <Button asChild variant="ghost">
            <Link to="/sign-in">Sign in</Link>
          </Button>
          <Button asChild>
            <Link to="/sign-up">
              Start for free <ArrowRightIcon />
            </Link>
          </Button>
        </div>
        <Button aria-label="Menu" className="md:hidden" onClick={() => setOpen(!open)} size="icon" variant="ghost">
          {open ? <XIcon /> : <ListIcon />}
        </Button>
      </div>
      {open && (
        <div className="mx-auto max-w-[86rem] border-t bg-paper px-4 py-4 md:hidden">
          <nav className="grid gap-1 text-sm">
            {links.map((l) => (
              <a className="py-2 text-muted-foreground" href={l.href} key={l.href} onClick={() => setOpen(false)}>
                {l.label}
              </a>
            ))}
            <a className="py-2 text-muted-foreground" href={DOCS}>
              Docs
            </a>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button asChild variant="outline">
                <Link to="/sign-in">Sign in</Link>
              </Button>
              <Button asChild>
                <Link to="/sign-up">Start free</Link>
              </Button>
            </div>
          </nav>
        </div>
      )}
    </header>
  );
}

// ---------------------------------------------------------------- hero

const HERO_CODE = [
  {
    name: "check.ts",
    code: `// Can this customer use the feature right now?
const { allowed, available } = await nummo.check({
  customerId: "user_123",
  featureId: "premium_message",
});

if (!allowed) return showUpgrade();`,
  },
  {
    name: "track.ts",
    code: `// Record usage. Credits are deducted in real time,
// overage is pulled in USDC once it adds up.
await nummo.track({
  customerId: "user_123",
  featureId: "premium_message",
  value: 1,
});`,
  },
  {
    name: "attach.ts",
    code: `// Put a customer on a plan. Paid plans return a
// checkout link: they approve a ceiling once, in their wallet.
const { checkoutUrl } = await nummo.attach({
  customerId: "user_123",
  planId: "pro",
});`,
  },
];

function Hero() {
  return (
    <section className="dark relative grid grid-cols-1 overflow-hidden bg-plum text-foreground lg:grid-cols-[1.05fr_1fr]">
      <div className="relative flex min-w-0 flex-col gap-10 px-5 pt-8 pb-8 md:px-8 md:pt-10 lg:pb-10">
        <a
          className="caption flex w-max items-center gap-2 rounded-lg bg-white/8 py-1 pr-3 pl-1 text-foreground/85 transition-colors hover:bg-white/14"
          href={`${GITHUB}/blob/master/docs/03-solana-settlement.md`}
          rel="noopener"
          target="_blank"
        >
          <span className="rounded-md bg-volt px-1.5 py-0.5 font-semibold text-plum">New</span>
          Solana Subscriptions program
          <ArrowRightIcon className="size-3" />
        </a>
        <div>
          <h1 className="max-w-3xl text-balance font-normal text-[2.9rem] leading-[0.98] tracking-[-0.045em] sm:text-6xl xl:text-[5.4rem]">Usage billing that settles in seconds.</h1>
          <p className="mt-6 max-w-xl text-pretty text-foreground/75 leading-relaxed md:text-lg">
            Subscriptions, credits and metered pricing for AI and API startups, paid in USDC on Solana. Three API calls in your app; customers approve once in their wallet; money lands in yours.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Button asChild size="lg">
              <Link to="/sign-up">
                Start for free <ArrowRightIcon />
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <a href={`${DOCS}/quickstart.md`} rel="noopener" target="_blank">
                Read the quickstart
              </a>
            </Button>
          </div>
        </div>
        <div className="mt-auto space-y-4">
          <InstallLine />
          <p className="caption text-foreground/55">Open source · Apache-2.0 · non-custodial</p>
        </div>
        <span aria-hidden className="guide-y absolute inset-y-0 right-0 hidden w-px lg:block" />
      </div>
      <div className="relative min-h-[320px] min-w-0">
        <span aria-hidden className="guide-x absolute inset-x-0 top-[8.3%] h-px" />
        <HeroArt className="absolute inset-0 h-full w-full" />
        <span className="absolute top-5 right-5 md:top-7 md:right-7">
          <Logo className="text-base" tone="volt" />
        </span>
      </div>
    </section>
  );
}

function InstallLine() {
  const cmd = "git clone https://github.com/ommgh/nummo";
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="flex w-full max-w-xl items-center gap-3 rounded-lg border border-foreground/20 border-dashed px-4 py-2.5 text-left font-mono text-foreground/70 text-xs transition-colors hover:border-volt/70 hover:text-foreground"
      onClick={async () => {
        await navigator.clipboard.writeText(cmd);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      type="button"
    >
      <span className="text-volt">$</span>
      <span className="flex-1 truncate">{cmd}</span>
      {copied ? <CheckIcon className="size-3.5 text-volt" /> : <CopyIcon className="size-3.5" />}
    </button>
  );
}

// ---------------------------------------------------------------- built on

function BuiltOn() {
  const items = ["Solana Subscriptions", "USDC", "Wallet Standard", "Phantom", "Solflare", "Backpack", "x402", "PostgreSQL", "TypeScript SDK", "Apache-2.0"];
  return (
    <div className="flex items-center gap-8 overflow-hidden bg-volt py-4 text-plum">
      <p className="caption shrink-0 pl-5 font-semibold md:pl-8">Built on</p>
      <div className="relative flex-1 overflow-hidden [mask-image:linear-gradient(90deg,transparent,black_8%,black_92%,transparent)]">
        <div className="flex w-max animate-marquee gap-12">
          {[...items, ...items].map((t, i) => (
            <span className="flex items-center gap-2.5 whitespace-nowrap font-medium text-sm" key={i}>
              <Spark className="size-3" />
              {t}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- problem

function Problem() {
  const rows = [
    { icon: <HandCoinsIcon />, tile: "bg-plum text-volt", title: "Fees that eat micropayments", card: "2.9% + 30¢ per charge makes a 5¢ API call unbillable.", sol: "A pull costs a fraction of a cent, so you can settle small amounts often." },
    { icon: <TimerIcon />, tile: "bg-lavender text-plum", title: "Money that arrives next week", card: "Card payouts take days, and chargebacks can claw them back for months.", sol: "USDC lands in your wallet when the transaction confirms, in seconds." },
    { icon: <GlobeHemisphereWestIcon />, tile: "bg-mist text-paper", title: "Customers you can't charge", card: "Plenty of developers and agents have no card that works on your checkout.", sol: "Anyone with a Solana wallet and USDC can pay, from any country." },
  ];
  return (
    <Sheet label="The problem" meta="01 · Why card rails fail">
      <SectionHead
        eyebrow="01 · The problem"
        intro="Usage pricing is how AI products are sold now, but the payment rails underneath were built for monthly seat licences. So every startup ends up rebuilding balances, limits and retries on top of a card processor."
        title="Card rails weren't built for usage."
      />
      <div className="mt-14 grid gap-px border bg-border md:grid-cols-3">
        {rows.map((r, i) => (
          <div className="flex flex-col gap-5 bg-paper p-6 md:p-7" key={r.title}>
            <div className="flex items-center justify-between">
              <IconTile className={r.tile}>{r.icon}</IconTile>
              <span className="caption text-muted-foreground">0{i + 1}</span>
            </div>
            <h3 className="font-medium text-xl tracking-tight">{r.title}</h3>
            <p className="flex gap-2.5 text-muted-foreground text-sm leading-relaxed">
              <XIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
              {r.card}
            </p>
            <p className="flex gap-2.5 text-sm leading-relaxed">
              <CheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
              {r.sol}
            </p>
          </div>
        ))}
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- how it works

function HowItWorks() {
  const steps = [
    {
      art: <Wallet />,
      label: "Approve",
      title: "Your customer approves a ceiling, once",
      body: "At checkout they sign a Solana Subscriptions approval in their own wallet: up to 70 USDC every 30 days, say. They need USDC, not SOL: nummo pays the fees.",
    },
    {
      art: <Meter />,
      label: "Meter",
      title: "nummo meters, and pulls what's owed",
      body: "check() and track() keep balances in real time. Renewals, overage and auto top-ups are pulled within the signed ceiling, never above it, enforced on-chain.",
    },
    {
      art: <Vault />,
      label: "Settle",
      title: "USDC lands in your wallet",
      body: "Every pull goes straight from the customer to the wallet that owns the plan. nummo never holds funds, and the puller key can only pay you.",
    },
  ];
  return (
    <section className="dark relative overflow-hidden bg-plum px-5 py-14 text-foreground md:px-8 md:py-20" id="how">
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[1fr_minmax(0,22rem)] md:items-start">
        <div>
          <Eyebrow spark="text-volt">02 · How it works</Eyebrow>
          <h2 className="mt-4 max-w-3xl text-balance font-normal text-[2.5rem] leading-[1.02] tracking-[-0.04em] md:text-6xl">Approve once. Bill exactly. Settle on-chain.</h2>
        </div>
        <p className="text-pretty text-foreground/70 text-sm leading-relaxed md:pt-2 md:text-right">
          nummo is the stateful billing layer on top of Solana's Subscriptions and Allowances program. The chain holds the money and the consent; nummo holds the ledger.
        </p>
      </div>
      <ol className="mt-12 grid gap-10 md:grid-cols-3 md:gap-6">
        {steps.map((s, i) => (
          <li className="flex flex-col" key={s.title}>
            <div className="mx-auto w-full max-w-[17rem]">{s.art}</div>
            <p className="caption mt-2 text-center text-foreground/60">
              0{i + 1} · {s.label}
            </p>
            <h3 className="mt-5 font-medium text-xl tracking-tight">{s.title}</h3>
            <p className="mt-2 text-foreground/65 text-sm leading-relaxed">{s.body}</p>
          </li>
        ))}
      </ol>
      <FlowDiagram />
    </section>
  );
}

/** Customer wallet → (signed ceiling) → Subscriptions program → (pull) → merchant wallet, with nummo beside it. */
function FlowDiagram() {
  return (
    <div className="mt-14 grid items-stretch gap-3 text-xs md:grid-cols-[1fr_auto_1.3fr_auto_1fr]">
      <Node icon={<UsersThreeIcon />} sub="signs the ceiling once" tag="Customer" title="Customer wallet" />
      <Arrow label="up to the ceiling" />
      <div className="flex flex-col justify-center gap-3 bg-haze p-5 text-ink">
        <span className="caption text-ink/60">Program</span>
        <div className="font-medium text-base">Solana Subscriptions program</div>
        <div className="text-ink/70">enforces amount, period and destination</div>
        <div className="flex items-center gap-2 rounded-lg border border-plum/25 border-dashed px-3 py-2 text-plum">
          <LogoMark className="size-4" />
          nummo ledger · meters usage · asks for the pull
        </div>
      </div>
      <Arrow label="USDC" />
      <Node accent icon={<WalletIcon />} sub="owns the plan" tag="Merchant" title="Your wallet" />
    </div>
  );
}

function Node({ icon, title, sub, tag, accent }: { icon: ReactNode; title: string; sub: string; tag: string; accent?: boolean }) {
  return (
    <div className={cn("flex flex-col justify-center gap-3 border p-5", accent && "border-transparent bg-volt text-plum")}>
      <span className={cn("caption", accent ? "text-plum/70" : "text-foreground/55")}>{tag}</span>
      <div className="flex items-center gap-3">
        <IconTile className={cn("size-9", accent ? "bg-plum text-volt" : "bg-white/10 text-volt")}>{icon}</IconTile>
        <div>
          <div className="font-medium text-sm">{title}</div>
          <div className={accent ? "text-plum/75" : "text-foreground/60"}>{sub}</div>
        </div>
      </div>
    </div>
  );
}

function Arrow({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-1 text-foreground/60 md:flex-col">
      <span className="caption text-[11px]">{label}</span>
      <svg className="h-3 w-12 rotate-90 md:w-16 md:rotate-0" fill="none" viewBox="0 0 64 12">
        <line className="animate-flow" stroke="currentColor" strokeDasharray="4 4" x1="0" x2="58" y1="6" y2="6" />
        <path d="M56 1l6 5-6 5" stroke="currentColor" />
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------- three calls

const CONFIG_CODE = `import { defineConfig, feature, plan, usdc } from "@usenummo/config";

const basic = feature({ id: "basic_message", type: "metered" });
const premium = feature({ id: "premium_message", type: "metered" });
const credits = feature({
  id: "credits",
  type: "credit_system",
  rates: [
    { feature: "basic_message", credits: 1 },
    { feature: "premium_message", credits: 10 },
  ],
});

export default defineConfig({
  features: [basic, premium, credits],
  plans: [
    plan({
      id: "pro",
      version: 1,
      name: "Pro",
      price: { amount: usdc("20"), period: "30d" },
      items: [{
        feature: "credits",
        included: 1000,
        reset: "period",
        overage: { price: usdc("0.01"), per: 1, cap: usdc("50") },
      }],
    }),
  ],
});`;

function ThreeCalls() {
  const bullets = [
    { icon: <TerminalWindowIcon />, tile: "bg-plum text-volt", title: "Pricing as code", body: "Features, plans, credits and overage in one TypeScript file. nummo push applies it; versions keep existing customers on their terms." },
    { icon: <LightningIcon />, tile: "bg-volt text-plum", title: "check() before, track() after", body: "One call to gate a feature, one to record what was used. Idempotent, and fast enough for the hot path." },
    { icon: <ReceiptIcon />, tile: "bg-lavender text-plum", title: "attach() for everything paid", body: "New plans, upgrades with proration, scheduled downgrades and top-ups all return a checkout link or settle straight away." },
  ];
  return (
    <Sheet label="Developer experience" meta="03 · Three calls">
      <SectionHead
        eyebrow="03 · Developer experience"
        intro="Your billing logic moves out of your codebase and into a config file. Change prices without a deploy, and stop writing webhook handlers for card edge cases."
        title="Your pricing in one file. Three calls in your app."
      />
      <div className="mt-14 grid grid-cols-1 gap-10 xl:grid-cols-[1fr_1.25fr] xl:gap-12">
        <ul className="grid content-start gap-px self-start border bg-border">
          {bullets.map((b) => (
            <li className="flex gap-4 bg-paper p-5" key={b.title}>
              <IconTile className={b.tile}>{b.icon}</IconTile>
              <div>
                <h3 className="font-medium text-lg tracking-tight">{b.title}</h3>
                <p className="mt-1 text-muted-foreground text-sm leading-relaxed">{b.body}</p>
              </div>
            </li>
          ))}
        </ul>
        <CodeWindow tabs={[{ name: "nummo.config.ts", code: CONFIG_CODE }, ...HERO_CODE]} />
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- agents

const AGENT_CODE = [
  {
    name: "sell.ts",
    code: `// Your API: sell credits to agents, and serve calls paid with them.
const publicUrl = "https://api.example.com";

app.post("/credits", nummo.creditStore({
  featureId: "credits",
  publicUrl,
}).hono());

const gate = nummo.paywall({
  featureId: "premium_message",
  publicUrl,
  creditsUrl: "/credits",
});
app.post("/agent/chat", gate.hono(), handler);`,
  },
  {
    name: "buy.ts",
    code: `// The agent: one payment from its wallet, over x402 or MPP...
const res = await wallet.fetch(
  "https://api.example.com/credits?amount=5",
  { method: "POST" },
);
const { key } = await res.json();

// ...then ordinary requests. No transaction per call.
await fetch("https://api.example.com/agent/chat", {
  method: "POST",
  headers: { authorization: \`Bearer \${key}\` },
  body: JSON.stringify({ message: "hi" }),
});`,
  },
  {
    name: "budget.ts",
    code: `// Give an agent part of a customer's balance, with a limit.
const { key } = await nummo.keys.create({
  customerId: "user_123",
  name: "research agent",
  maxPerRequest: "10",
  budget: { amount: "500", window: "day" },
});`,
  },
];

function Agents() {
  const points = [
    { icon: <WalletIcon />, tile: "bg-plum text-volt", title: "Pay once, call many times", body: "An agent buys a credit pack with USDC from its wallet. No account, no card, no browser. After that, calls draw on the balance." },
    { icon: <GaugeIcon />, tile: "bg-volt text-plum", title: "Budgets that hold", body: "Limit a key per request and per hour, day or month. Past the limit it is refused, not billed." },
    { icon: <StackIcon />, tile: "bg-lavender text-plum", title: "One ledger for people and agents", body: "Subscribers, signed-in users and wallets share the same balances, prices and dashboard." },
  ];
  return (
    <Sheet id="agents" label="AI agents" meta="04 · Agents that pay" tone="haze">
      <SectionHead
        eyebrow="04 · AI agents"
        intro="Agents can hold a wallet but not a card. nummo speaks x402 and MPP, the open protocols for paying over HTTP, and adds the balance they leave out."
        title="Let agents buy your credits."
      />
      <div className="mt-14 grid grid-cols-1 gap-10 xl:grid-cols-[1.25fr_1fr] xl:gap-12">
        <CodeWindow tabs={AGENT_CODE} />
        <ul className="grid content-start gap-px self-start border bg-border">
          {points.map((b) => (
            <li className="flex gap-4 bg-paper p-5" key={b.title}>
              <IconTile className={b.tile}>{b.icon}</IconTile>
              <div>
                <h3 className="font-medium text-lg tracking-tight">{b.title}</h3>
                <p className="mt-1 text-muted-foreground text-sm leading-relaxed">{b.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- pricing models

function PricingModels() {
  // The guide's "Primary logo" grounds: plum, volt, haze, white, plus lavender and mist.
  const models = [
    { icon: <ArrowsClockwiseIcon />, title: "Subscriptions", body: "Flat fees on any period, with free trials and discount codes. Renewed by pull, no card on file.", cls: "bg-plum text-white", sub: "text-white/75", tile: "bg-volt text-plum" },
    { icon: <ChartLineUpIcon />, title: "Usage-based", body: "Pay as you go per call, token or minute. Overage is pulled once it reaches your threshold.", cls: "bg-volt text-plum", sub: "text-plum/75", tile: "bg-plum text-volt" },
    { icon: <CoinsIcon />, title: "Credits", body: "One balance many features draw from, at different rates. Perfect for AI models.", cls: "bg-lavender text-plum", sub: "text-plum/75", tile: "bg-plum text-volt" },
    { icon: <PlusCircleIcon />, title: "Top-ups", body: "One-off credit packs, or automatic refills when a balance runs low, within a cap.", cls: "bg-haze text-plum", sub: "text-plum/70", tile: "bg-plum text-volt" },
    { icon: <StackIcon />, title: "Hybrid plans", body: "A free tier, a base fee with included usage, metered overage under a cap, and add-ons on top.", cls: "bg-mist text-white", sub: "text-white/80", tile: "bg-white text-mist" },
    { icon: <CubeIcon />, title: "Autopay for your own bills", body: "Already have billing? Customers sign one monthly cap, and you collect each invoice in USDC with one API call.", cls: "border bg-paper text-ink", sub: "text-muted-foreground", tile: "bg-plum text-volt" },
  ];
  return (
    <Sheet id="models" label="Pricing models" meta="05 · Plans that fit">
      <SectionHead
        eyebrow="05 · Pricing models"
        intro="Combine them in one plan. Per-seat pricing and discount codes are not built yet. Upgrades are prorated and charged now; downgrades wait for the period to end. All of it enforced by the ceiling your customer signed."
        title="Flat, metered, credits, or all three."
      />
      <div className="mt-14 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {models.map((m, i) => (
          <div className={cn("group flex min-h-60 flex-col gap-3 p-6 md:p-7", m.cls)} key={m.title}>
            <div className="flex items-start justify-between">
              <span className="caption opacity-70">0{i + 1}</span>
              <IconTile className={cn("size-12 transition-transform duration-300 group-hover:-rotate-6 [&_svg]:size-6", m.tile)}>{m.icon}</IconTile>
            </div>
            <h3 className="mt-auto font-medium text-2xl tracking-tight">{m.title}</h3>
            <p className={cn("text-sm leading-relaxed", m.sub)}>{m.body}</p>
          </div>
        ))}
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- features

function Features() {
  const features = [
    { icon: <GaugeIcon />, title: "Real-time balances", body: "Included, granted and topped-up balances stacked per feature, deducted soonest-expiring first." },
    { icon: <ArrowsClockwiseIcon />, title: "Plan changes", body: "Prorated upgrades charged now, downgrades scheduled for the period end. Old versions are grandfathered." },
    { icon: <CreditCardIcon />, title: "Hosted checkout", body: "A page that connects Phantom, Solflare or Backpack, checks the USDC balance and asks for one signature." },
    { icon: <UsersThreeIcon />, title: "Customer portal", body: "Customers see their plan and balances, buy top-ups, switch plans and cancel or resume from their wallet." },
    { icon: <WebhooksLogoIcon />, title: "Webhooks", body: "Subscriptions, payments and failures pushed to your server, signed, with retries and a delivery log." },
    { icon: <ShieldCheckIcon />, title: "Reconciled with the chain", body: "nummo verify compares every plan and subscription with on-chain state and flags any drift." },
    { icon: <LockKeyIcon />, title: "Non-custodial", body: "Payments go from customer to merchant. The puller can only pay your wallet, up to what was signed." },
    { icon: <TerminalWindowIcon />, title: "CLI and SDK", body: "Typed TypeScript SDK, a CLI for config, plans and wallets, and test and live environments like Stripe." },
  ];
  return (
    <Sheet id="features" label="Features" meta="06 · What's included" tone="haze">
      <SectionHead
        eyebrow="06 · Features"
        intro="The parts every usage-priced product needs, done once, properly, and open source."
        title="Everything you need for AI and usage billing."
      />
      <div className="mt-14 grid gap-px border bg-border sm:grid-cols-2 xl:grid-cols-4">
        {features.map((f, i) => (
          <div className="group relative flex flex-col gap-3 bg-paper p-6 transition-colors hover:bg-lavender-100" key={f.title}>
            <div className="flex items-center justify-between">
              <IconTile className="bg-haze text-plum transition-colors group-hover:bg-plum group-hover:text-volt">{f.icon}</IconTile>
              <span className="caption text-muted-foreground">{String(i + 1).padStart(2, "0")}</span>
            </div>
            <h3 className="mt-3 font-medium text-lg tracking-tight">{f.title}</h3>
            <p className="text-muted-foreground text-sm leading-relaxed">{f.body}</p>
          </div>
        ))}
      </div>
      <DashboardPreview />
    </Sheet>
  );
}

/** A static picture of the dashboard, drawn in HTML so it stays sharp and on-brand. */
function DashboardPreview() {
  const bars = [3, 5, 4, 6, 5, 8, 7, 9, 6, 10, 9, 12, 11, 14, 12, 15, 13, 17, 16, 19];
  const nav = ["Overview", "Customers", "Plans", "Payments", "Usage"];
  return (
    <div className="mt-10 border bg-paper">
      <div className="flex items-center justify-between border-b px-4 py-2.5">
        <span className="caption text-muted-foreground">Dashboard · overview, illustrated</span>
        <span className="flex gap-1.5">
          <span className="size-2.5 rounded-[3px] bg-plum" />
          <span className="size-2.5 rounded-[3px] bg-lavender" />
          <span className="size-2.5 rounded-[3px] bg-volt" />
        </span>
      </div>
      <div className="grid md:grid-cols-[200px_1fr]">
        <div className="hidden flex-col gap-1 bg-plum p-3 text-white md:flex">
          <span className="mb-3 px-2 pt-1">
            <Logo className="text-sm" tone="volt" />
          </span>
          {nav.map((n, i) => (
            <span className={cn("flex items-center gap-2 rounded-md px-2 py-1.5 text-xs", i === 0 ? "bg-white/12 text-white shadow-[inset_3px_0_0_var(--color-volt)]" : "text-white/60")} key={n}>
              {n}
            </span>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-px bg-border md:grid-cols-4">
          {[
            ["Customers", "1,284", "bg-plum"],
            ["Paid subscribers", "312", "bg-lavender"],
            ["Run rate, 30 days", "9.4K", "bg-mist"],
            ["Collected, 30 days", "11.2K", "bg-volt"],
          ].map(([k, v, c]) => (
            <div className="bg-paper p-4" key={k}>
              <div className="caption flex items-center gap-1.5 text-muted-foreground">
                <span className={cn("size-2 rounded-[2px]", c)} />
                {k}
              </div>
              <div className="mt-3 font-medium font-wide text-3xl tabular-nums tracking-tight">{v}</div>
            </div>
          ))}
          <div className="col-span-2 bg-paper p-4 md:col-span-4">
            <div className="mb-4 flex items-center gap-2 text-sm">
              Collected <span className="rounded-md bg-plum px-2 py-0.5 font-medium text-[11px] text-volt">11,204 USDC</span>
            </div>
            <div className="flex h-36 items-end gap-1.5">
              {bars.map((h, i) => (
                <div className={cn("flex-1 rounded-t-[3px]", i === bars.length - 1 ? "bg-volt shadow-[inset_0_0_0_1px_var(--color-plum)]" : "bg-plum")} key={i} style={{ height: `${(h / 19) * 100}%` }} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- numbers

function Numbers() {
  const stats = [
    { value: "< 1¢", label: "Fee per pull", body: "Solana transaction fees, paid by nummo's puller, not your customer." },
    { value: "Seconds", label: "To settle", body: "A pull is final once confirmed. No payout schedule, no reserve." },
    { value: "0", label: "Funds held", body: "Customer to merchant, directly. nummo is software, not a custodian." },
    { value: "100%", label: "Open source", body: "Apache-2.0. Self-host it, read it, change it." },
  ];
  return (
    <section className="relative grid grid-cols-1 overflow-hidden bg-volt text-plum lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="px-5 py-14 md:px-8 md:py-20">
        <Eyebrow className="text-plum/70">In numbers</Eyebrow>
        <div className="mt-10 grid gap-px bg-plum/15 sm:grid-cols-2 xl:grid-cols-4">
          {stats.map((s) => (
            <div className="bg-volt py-5 sm:p-6" key={s.label}>
              <div className="caption text-plum/65">{s.label}</div>
              <div className="mt-3 font-medium font-wide text-5xl tracking-[-0.045em]">{s.value}</div>
              <p className="mt-3 text-plum/75 text-xs leading-relaxed">{s.body}</p>
            </div>
          ))}
        </div>
      </div>
      <div className="relative hidden items-end justify-center bg-haze px-6 pt-10 lg:flex">
        <span aria-hidden className="blueprint absolute inset-0 opacity-70" />
        <div className="relative w-full max-w-[15rem]">
          <Mascot className="relative z-10 mx-auto w-44 animate-bob" pose="coin" />
          <ChipStack className="-mt-8" />
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- FAQ

function Faq() {
  const items = [
    {
      q: "Do my customers need SOL, or a crypto background?",
      a: "They need a Solana wallet with USDC in it, nothing else. nummo's puller pays the network fees and the rent for their subscription record, so the wallet never needs SOL. The checkout shows the price, the period and the most that can ever be charged before they sign.",
    },
    {
      q: "Does nummo ever hold my money?",
      a: "No. Every payment moves from the customer's wallet to the wallet that owns your plan, in one transaction. The puller key on the server can only send funds to your wallet, and only up to the ceiling each customer signed.",
    },
    {
      q: "How is this different from Stripe Billing, Orb or Autumn?",
      a: "Those sit on card rails. nummo does the same job (entitlements, metering, credits, plan changes) but settles in USDC on Solana: fees small enough for micropayments, money in your wallet in seconds, no chargebacks, and customers anywhere in the world.",
    },
    {
      q: "What happens if a payment fails?",
      a: "The subscription goes past due and nummo retries on a schedule you set (1h, 6h, 24h, 72h by default), sending a webhook each time. If the last retry fails, the plan ends and the customer falls back to your free plan.",
    },
    {
      q: "Can I self-host it?",
      a: "Yes. nummo is two Node processes and a Postgres database, with a Dockerfile. Running your own copy is the way to use it today: there is no hosted service yet.",
    },
    {
      q: "Has it handled real money?",
      a: "Not yet. nummo has only run on Solana devnet, with test tokens. Live keys are built to settle in USDC on mainnet, but nobody has done that so far. If you go first, work through the checklist in the self-hosting guide and start with small amounts.",
    },
    {
      q: "Which networks and stablecoins?",
      a: "Test keys use devnet USDC, so you can build the whole flow without real money. Live keys use USDC on Solana mainnet. Other stablecoins are on the roadmap.",
    },
  ];
  return (
    <Sheet id="faq" label="FAQ" meta="07 · Questions">
      <div className="grid grid-cols-1 gap-10 xl:grid-cols-[1fr_1.6fr]">
        <div>
          <Eyebrow className="lg:hidden">07 · FAQ</Eyebrow>
          <h2 className="mt-4 text-balance font-medium text-[2.5rem] leading-[1.02] tracking-[-0.04em] md:text-6xl lg:mt-0">Questions, answered.</h2>
        </div>
        <Accordion className="border-t" collapsible type="single">
          {items.map((it, i) => (
            <AccordionItem key={it.q} value={it.q}>
              <AccordionTrigger className="gap-4 py-5 text-left text-base hover:no-underline md:text-lg">
                <span className="flex gap-4">
                  <span className="caption mt-1.5 text-muted-foreground">{String(i + 1).padStart(2, "0")}</span>
                  {it.q}
                </span>
              </AccordionTrigger>
              <AccordionContent className="max-w-3xl pb-6 pl-10 text-muted-foreground text-sm leading-relaxed">{it.a}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>
    </Sheet>
  );
}

// ---------------------------------------------------------------- final CTA and footer

function FinalCta() {
  return (
    <section className="relative overflow-hidden bg-haze text-plum">
      <ConvergeArt className="h-40 md:h-56" />
      <div className="-mt-10 px-5 pb-6 text-center md:-mt-16 md:px-8">
        <h2 className="mx-auto max-w-3xl text-balance font-medium text-[2.6rem] leading-[1] tracking-[-0.045em] md:text-7xl">Start billing in USDC today.</h2>
        <p className="mx-auto mt-5 max-w-xl text-plum/70">Free and open source. Build the whole flow on devnet first: no real money, no card, no wallet needed to sign up.</p>
        <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
          <Button asChild size="lg">
            <Link to="/sign-up">
              Create your account <ArrowRightIcon />
            </Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <a href={GITHUB} rel="noopener" target="_blank">
              <GithubLogoIcon /> Star on GitHub
            </a>
          </Button>
        </div>
      </div>
      <div className="mx-auto mt-6 grid max-w-4xl grid-cols-3 items-end gap-4 px-6">
        <Mascot className="w-full max-w-[11rem] justify-self-center" pose="wave" />
        <Mascot className="w-full max-w-[11rem] justify-self-center" pose="sit" />
        <Mascot className="w-full max-w-[11rem] justify-self-center" pose="coin" />
      </div>
    </section>
  );
}

export function Footer() {
  const cols = [
    { title: "Product", links: [["How it works", "/#how"], ["Pricing models", "/#models"], ["Features", "/#features"], ["Dashboard", "/dashboard"]] },
    { title: "Developers", links: [["Quickstart", `${DOCS}/quickstart.md`], ["Pricing config", `${DOCS}/pricing-config.md`], ["Billing flows", `${DOCS}/billing-flows.md`], ["Self-hosting", `${DOCS}/deploy.md`], ["For coding agents", "/skill.md"]] },
    { title: "Project", links: [["GitHub", GITHUB], ["Settlement design", `${GITHUB}/blob/master/docs/03-solana-settlement.md`], ["Licence (Apache-2.0)", `${GITHUB}/blob/master/LICENSE`], ["Terms of Service", "/terms"], ["Privacy Policy", "/privacy"]] },
  ];
  return (
    <footer className="mx-auto max-w-[88rem] px-3 pb-3 md:px-4 md:pb-4">
      <div className="bg-paper">
        <div className="grid gap-10 px-5 pt-12 pb-10 md:grid-cols-[1.6fr_repeat(3,1fr)] md:px-8">
          <div className="space-y-4">
            <Logo />
            <p className="max-w-xs text-muted-foreground text-sm leading-relaxed">Open-source usage billing for AI and API startups, settled in USDC on Solana.</p>
          </div>
          {cols.map((c) => (
            <div key={c.title}>
              <h3 className="caption mb-4 font-medium text-muted-foreground">{c.title}</h3>
              <ul className="grid gap-2.5 text-sm">
                {c.links.map(([label, href]) => (
                  <li key={label}>
                    {/* Pages of this app; "/#…" and files such as /skill.md are plain links. */}
                    {/^\/[a-z-]+$/.test(href!) ? (
                      <Link className="underline-offset-4 hover:text-plum hover:underline" to={href!}>
                        {label}
                      </Link>
                    ) : (
                      <a className="underline-offset-4 hover:text-plum hover:underline" href={href} rel={href!.startsWith("http") ? "noopener" : undefined} target={href!.startsWith("http") ? "_blank" : undefined}>
                        {label}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className="caption relative flex flex-wrap items-center justify-between gap-3 px-5 py-5 text-muted-foreground md:px-8">
          <span aria-hidden className="guide-x absolute inset-x-0 top-0 h-px" />
          <span>© {new Date().getFullYear()} nummo · Apache-2.0</span>
          <span>Non-custodial software. Not financial or legal advice.</span>
        </div>
      </div>
    </footer>
  );
}

