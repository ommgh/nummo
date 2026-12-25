import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { SpendKeys } from "@/components/spend-keys";
import { type Stat, StatCards } from "@/components/stats";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { AgentReport, UnresolvedPayment } from "@/lib/types";
import { ago, compact, count, dateTime, num, protocolLabel, usdc } from "@/lib/format";
import { cn } from "@/lib/utils";
import { AddressLink, ErrorNote, LoadingRows, PageHeader, Panel, Snippet, StatusBadge, TxLink } from "@/dashboard/ui";
import { useCanManage, useSession } from "@/dashboard/session";

const GUIDE = "https://github.com/ommgh/nummo/blob/master/docs/guide/agent-credits.md";

export function AgentsPage() {
  const { data: r, error, reload } = useApi<AgentReport>("/agents");
  const quiet = r && r.packs + r.requests === 0;
  return (
    <>
      <PageHeader description="What AI agents bought from you over x402 and MPP in the last 30 days, and what they spent of it." title="Agents" />
      <div className="grid grid-cols-1 gap-6">
        {error ? (
          <ErrorNote error={error} onRetry={reload} />
        ) : !r ? (
          <LoadingRows />
        ) : (
          <>
            {r.unresolved.length > 0 && <Unresolved onChecked={reload} payments={r.unresolved} />}
            {quiet ? <HowToSell forSale={r.forSale} /> : <Figures r={r} />}
          </>
        )}
        <SpendKeys />
      </div>
    </>
  );
}

function Figures({ r }: { r: AgentReport }) {
  const calls = r.spent.reduce((n, s) => n + s.calls, 0);
  const list = (xs: { featureId: string; quantity: string }[]) => xs.map((x) => `${compact(x.quantity)} ${x.featureId}`).join(", ");
  const stats: Stat[] = [
    { label: "Credit packs sold", value: usdc(r.packAmount, { compact: true }), unit: "USDC", foot: r.packs ? `${count(r.packs, "pack")}: ${list(r.sold)}` : "none yet" },
    { label: "Requests paid one by one", value: usdc(r.requestAmount, { compact: true }), unit: "USDC", foot: count(r.requests, "request") },
    { label: "Calls paid from a balance", value: compact(calls), foot: calls ? `${list(r.spent)} spent` : "no credits spent yet" },
    { label: "Agent wallets", value: r.wallets.toLocaleString(), foot: "paid you at least once" },
  ];
  return (
    <>
      <div className="grid grid-cols-1 gap-px border bg-border md:grid-cols-2 xl:grid-cols-4">
        <StatCards stats={stats} />
      </div>
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3">
        <Protocols protocols={r.protocols} />
        <Panel className="lg:col-span-2" description="By USDC paid, 30 days." title="Top wallets">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="ps-5">Wallet</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead className="text-right">Packs</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">Paid</TableHead>
                <TableHead className="pe-5 text-right">Last paid</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {r.topWallets.map((w) => (
                <TableRow className="h-12" key={w.wallet}>
                  <TableCell className="ps-5">
                    <AddressLink address={w.wallet} />
                  </TableCell>
                  <TableCell className="max-w-40 truncate">
                    <Link className="hover:text-primary" to={`/dashboard/customers/${encodeURIComponent(w.customerId)}`}>
                      {w.customerId === `wallet:${w.wallet}` ? "its own balance" : w.customerId}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{num(w.packs)}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(w.requests)}</TableCell>
                  <TableCell className="text-right tabular-nums">{usdc(w.amount)} USDC</TableCell>
                  <TableCell className="pe-5 text-right text-muted-foreground">{ago(w.lastAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Panel>
      </div>
    </>
  );
}

/** Each protocol keeps its colour, whichever took more. */
const PROTOCOL_FILL = { x402: "bg-chart-1", mpp: "bg-chart-2" };

function Protocols({ protocols }: { protocols: AgentReport["protocols"] }) {
  const total = protocols.reduce((s, p) => s + Number(p.amount), 0);
  const shown = (["x402", "mpp"] as const).map((protocol) => protocols.find((p) => p.protocol === protocol) ?? { protocol, count: 0, amount: "0" });
  const pct = (amount: string) => (total > 0 ? (Number(amount) / total) * 100 : 0);
  return (
    <Panel description="Share of the USDC agents paid." title="Protocols">
      <div className="space-y-4 p-5">
        <div aria-hidden className="flex h-2.5 gap-0.5">
          {shown
            .filter((p) => Number(p.amount) > 0)
            .map((p) => (
              <div className={cn("h-full min-w-1", PROTOCOL_FILL[p.protocol])} key={p.protocol} style={{ flexGrow: Number(p.amount), flexBasis: 0 }} />
            ))}
        </div>
        <ul className="divide-y">
          {shown.map((p) => (
            <li className="flex items-center gap-3 py-2.5 text-sm first:pt-0 last:pb-0" key={p.protocol}>
              <span className={cn("size-2 shrink-0 rounded-[2px]", PROTOCOL_FILL[p.protocol])} />
              <span className="font-medium">{protocolLabel(p.protocol)}</span>
              <span className="text-muted-foreground text-xs">{count(p.count, "payment")}</span>
              <span className="ml-auto tabular-nums">{usdc(p.amount)} USDC</span>
              <span className="w-9 text-right text-muted-foreground text-xs tabular-nums">{Math.round(pct(p.amount))}%</span>
            </li>
          ))}
        </ul>
      </div>
    </Panel>
  );
}

const stateOf = (p: UnresolvedPayment) => (p.inProgress ? "pending" : p.status === "settled" ? "not_recorded" : "unconfirmed");

function Unresolved({ payments, onChecked }: { payments: UnresolvedPayment[]; onChecked: () => Promise<void> | void }) {
  const { env } = useSession();
  const canManage = useCanManage();
  const [checking, setChecking] = useState(false);

  async function check() {
    setChecking(true);
    try {
      const r = await api<{ recorded: number; failed: number; unresolved: number }>("/agents/reconcile", { body: {}, env });
      const parts = [r.recorded && `${r.recorded} recorded`, r.failed && `${r.failed} never went through`, r.unresolved && `${r.unresolved} still open`].filter(Boolean);
      toast.success(parts.join(", ") || "Nothing left to settle");
      await onChecked();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <Panel description="Sent by an agent, and not in your ledger yet: the network was slow to confirm, or a request was cut off." title={`${count(payments.length, "payment")} to settle`}>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="ps-5">When</TableHead>
            <TableHead>For</TableHead>
            <TableHead>From</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Transaction</TableHead>
            <TableHead className="pe-5">Problem</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {payments.map((p) => (
            <TableRow className="h-12" key={p.id}>
              <TableCell className="ps-5 text-muted-foreground">{dateTime(p.createdAt)}</TableCell>
              <TableCell>
                {num(p.quantity)} {p.featureId} <span className="text-muted-foreground text-xs">{protocolLabel(p.protocol)}</span>
              </TableCell>
              <TableCell>
                {p.customerId ? (
                  <Link className="hover:text-primary" to={`/dashboard/customers/${encodeURIComponent(p.customerId)}`}>
                    {p.customerId}
                  </Link>
                ) : p.wallet ? (
                  <AddressLink address={p.wallet} />
                ) : (
                  <span className="text-muted-foreground">unknown</span>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">{usdc(p.amount)} USDC</TableCell>
              <TableCell>
                <StatusBadge status={stateOf(p)} />
              </TableCell>
              <TableCell>{p.signature ? <TxLink signature={p.signature} /> : <span className="text-muted-foreground text-xs">not signed</span>}</TableCell>
              <TableCell className="min-w-56 max-w-64 whitespace-normal pe-5 text-muted-foreground text-xs">{p.error}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t p-5">
        <p className="text-muted-foreground text-sm">The worker checks these on-chain every minute and grants what was paid for.</p>
        {canManage && (
          <Button disabled={checking} onClick={() => void check()} size="sm" variant="outline">
            Check now
          </Button>
        )}
      </div>
    </Panel>
  );
}

function HowToSell({ forSale }: { forSale: AgentReport["forSale"] }) {
  const credits = forSale.topUps[0] ?? "credits";
  const priced = forSale.topUps.length > 0;
  const config = `topUps: [{ feature: "${credits}", price: usdc("1"), per: 100, min: usdc("1"), max: usdc("100") }],
payTo: "YourMerchantWa11et...",`;
  const server = `const publicUrl = "https://api.example.com"; // your own address

// Agents buy a pack of credits with one payment.
app.post("/credits", nummo.creditStore({ featureId: "${credits}", publicUrl }).hono());

// Each call spends them, or pays on the spot if the feature is in payPerUse.
const gate = nummo.paywall({ featureId: "${forSale.payPerUse[0] ?? "premium_message"}", publicUrl, creditsUrl: "/credits" });
app.post("/agent/chat", gate.hono(), handler);`;
  return (
    <Panel
      actions={
        <a className="inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground" href={GUIDE} rel="noopener" target="_blank">
          Guide <ArrowSquareOutIcon className="size-3" />
        </a>
      }
      description="No agent has paid you in the last 30 days. Agents need no account and no browser: a wallet with USDC is enough."
      title="Sell to agents"
    >
      <div className="grid grid-cols-1 gap-5 p-5">
        {!priced && (
          <div className="grid grid-cols-1 gap-2">
            <p className="text-sm">Price your credits in nummo.config.ts, then run nummo push:</p>
            <Snippet code={config} />
          </div>
        )}
        <div className="grid grid-cols-1 gap-2">
          <p className="text-sm">{priced ? "Your credits have a price. Add these two routes to your server:" : "Add these two routes to your server:"}</p>
          <Snippet code={server} />
        </div>
      </div>
    </Panel>
  );
}
