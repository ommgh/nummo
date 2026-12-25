import { Link } from "react-router";
import { ArrowRightIcon, CheckCircleIcon, CircleIcon } from "@phosphor-icons/react";
import { Dashboard } from "@/components/dashboard";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApi } from "@/hooks/use-api";
import type { Overview, Setup } from "@/lib/types";
import { useSession } from "@/dashboard/session";
import { ErrorNote, PageHeader } from "@/dashboard/ui";
import { cn } from "@/lib/utils";
import { Mascot } from "@/components/brand";

export function OverviewPage() {
  const { session, env } = useSession();
  const { data, error, reload } = useApi<Overview>("/overview");
  const first = session.user.name.split(" ")[0];
  return (
    <>
      <PageHeader
        actions={
          <Button asChild variant="outline">
            <Link to="/dashboard/customers">
              Customers <ArrowRightIcon />
            </Link>
          </Button>
        }
        description={`${session.org?.name} · ${env === "live" ? "live, settling on mainnet" : "test, settling on devnet"}`}
        title={`Welcome back${first ? `, ${first}` : ""}`}
      />
      {error ? (
        <ErrorNote error={error} onRetry={reload} />
      ) : !data ? (
        <div className="grid grid-cols-1 gap-px border bg-border md:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <div className="bg-background p-6" key={i}>
              <Skeleton className="h-20" />
            </div>
          ))}
          <div className="bg-background p-6 md:col-span-2 lg:col-span-4">
            <Skeleton className="h-72" />
          </div>
        </div>
      ) : (
        <>
          {!Object.values(data.setup).every(Boolean) && <GettingStarted setup={data.setup} />}
          <Dashboard o={data} />
        </>
      )}
    </>
  );
}

const GUIDE = "https://github.com/ommgh/nummo/blob/master/docs/guide";

/** The first-run checklist, from what the organization has really done. Gone once everything is. */
function GettingStarted({ setup }: { setup: Setup }) {
  const steps: { done: boolean; title: string; body: string; to?: string; href?: string }[] = [
    { done: setup.key, title: "Create an API key", body: "Your server calls nummo with a secret key.", to: "/dashboard/keys" },
    { done: setup.config, title: "Push your pricing", body: "Define features and plans in nummo.config.ts, then run nummo push.", href: `${GUIDE}/pricing-config.md` },
    { done: setup.plan, title: "Publish a paid plan", body: "Sign once with your wallet; payments land in it directly. Selling only credits? Set payTo instead.", to: "/dashboard/plans" },
    { done: setup.customer, title: "Add your first customer", body: "They appear the first time your server calls check, track or attach for them.", href: `${GUIDE}/quickstart.md` },
    { done: setup.payment, title: "Take your first payment", body: "attach() returns a checkout link; the customer signs with their wallet.", href: `${GUIDE}/billing-flows.md` },
    { done: setup.webhook, title: "Set a webhook", body: "Hear about renewals, failed payments and empty balances as they happen.", to: "/dashboard/webhooks" },
  ];
  const done = steps.filter((s) => s.done).length;
  return (
    <section className="dark relative mb-6 overflow-hidden bg-plum p-5 text-foreground md:p-7">
      <div aria-hidden className="blueprint pointer-events-none absolute inset-y-0 right-0 w-1/2 [mask-image:linear-gradient(90deg,transparent,black)]" />
      <div className="mb-6 flex items-end justify-between gap-6">
        <div>
          <p className="caption font-medium flex items-center gap-2 text-muted-foreground">
            <span className="size-2 rounded-[3px] bg-volt" />
            Getting started
          </p>
          <h2 className="mt-3 font-medium text-3xl tracking-[-0.03em]">Get set up</h2>
          <p className="mt-1 text-muted-foreground text-sm">
            {done === 0 ? "Six steps from zero to your first on-chain charge. About 30 minutes on devnet." : `${done} of ${steps.length} done.`}
          </p>
        </div>
        <Mascot body="volt" className="pointer-events-none -my-4 hidden w-32 shrink-0 lg:block" pose="point" />
      </div>
      <ol className="relative grid gap-px border bg-border sm:grid-cols-2 lg:grid-cols-3">
        {steps.map((s, i) => {
          const inner = (
            <>
              <div className="flex items-center gap-2 text-xs">
                {s.done ? <CheckCircleIcon aria-label="Done" className="size-4 text-volt" weight="fill" /> : <CircleIcon aria-label="To do" className="size-4 text-muted-foreground" />}
                <span className="caption font-medium text-muted-foreground">Step 0{i + 1}</span>
              </div>
              <p className={cn("font-medium text-sm", s.done && "text-muted-foreground line-through")}>{s.title}</p>
              <p className="text-muted-foreground text-xs leading-relaxed">{s.body}</p>
            </>
          );
          const cls = "flex h-full flex-col gap-2 bg-background p-4 transition-colors hover:bg-card";
          return (
            <li key={s.title}>
              {s.to ? (
                <Link className={cls} to={s.to}>
                  {inner}
                </Link>
              ) : (
                <a className={cls} href={s.href} rel="noopener" target="_blank">
                  {inner}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
