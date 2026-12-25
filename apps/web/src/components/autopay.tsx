import { useState } from "react";
import { toast } from "sonner";
import { HandCoinsIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { Autopay, Charge } from "@/lib/types";
import { dateTime, usdc } from "@/lib/format";
import { AddressLink, EmptyNote, ErrorNote, LoadingRows, Meter, Panel, StatusBadge, TxLink } from "@/dashboard/ui";
import { useSession } from "@/dashboard/session";

type Page = { charges: Charge[]; nextCursor: string | null };

/** What a customer signed for autopay, how much of it is left, and the charges made under it. */
export function AutopayPanel({ customerId }: { customerId: string }) {
  const base = `/customers/${encodeURIComponent(customerId)}`;
  const { env } = useSession();
  const autopay = useApi<{ autopay: Autopay | null }>(`${base}/autopay`);
  const first = useApi<Page>(`${base}/charges`);
  const [older, setOlder] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const charges = [...(first.data?.charges ?? []), ...(older?.charges ?? [])];
  const cursor = older ? older.nextCursor : first.data?.nextCursor;

  async function more() {
    setLoading(true);
    try {
      const p = await api<Page>(`${base}/charges?${new URLSearchParams({ cursor: cursor! })}`, { env });
      setOlder((o) => ({ charges: [...(o?.charges ?? []), ...p.charges], nextCursor: p.nextCursor }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Panel description="The customer signed once for an amount per period; POST /v1/charges collects what you work out." title="Autopay">
      {autopay.error ? <ErrorNote error={autopay.error} onRetry={autopay.reload} /> : !autopay.data ? <LoadingRows rows={2} /> : <Allowance a={autopay.data.autopay} />}
      <div className="border-t">
        {first.error ? (
          <ErrorNote error={first.error} onRetry={first.reload} />
        ) : !first.data ? (
          <LoadingRows rows={3} />
        ) : charges.length === 0 ? (
          <EmptyNote icon={<HandCoinsIcon />} title="No charges yet" />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-5">Created</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Details</TableHead>
                  <TableHead className="pe-5">Paid by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {charges.map((c) => (
                  <TableRow className="h-12" key={c.id}>
                    <TableCell className="ps-5 text-muted-foreground">{dateTime(c.createdAt)}</TableCell>
                    <TableCell className="min-w-48 max-w-72 whitespace-normal">{c.description}</TableCell>
                    <TableCell className="text-right tabular-nums">{usdc(c.amount)}</TableCell>
                    <TableCell>
                      <StatusBadge status={c.status} />
                    </TableCell>
                    <TableCell className="min-w-48 max-w-72 whitespace-normal text-muted-foreground text-xs">
                      {c.failure && (
                        <>
                          {c.failure.message ?? c.failure.reason}
                          {c.failure.nextRetryAt && <span className="block">next try {dateTime(c.failure.nextRetryAt)}</span>}
                        </>
                      )}
                    </TableCell>
                    <TableCell className="pe-5">{c.payment && <TxLink signature={c.payment.signature} />}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {cursor && (
          <div className="border-t px-5 py-3 text-center">
            <Button disabled={loading} onClick={() => void more()} size="sm" variant="ghost">
              Load older
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}

function Allowance({ a }: { a: Autopay | null }) {
  if (!a) return <p className="px-5 py-4 text-muted-foreground text-sm">Nothing is signed at the moment, so new charges are refused.</p>;
  const { balance, coversQueued, coversRemaining } = a.wallet;
  const short = coversQueued === false ? "too little for the charges waiting" : coversRemaining === false ? "less than may still be charged" : null;
  return (
    <div className="grid gap-x-10 gap-y-4 px-5 py-4 md:grid-cols-2">
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
          <span>
            <span className="font-medium tabular-nums">{usdc(a.remaining)} USDC</span> left to charge
          </span>
          <span className="text-muted-foreground text-xs tabular-nums">
            of {usdc(a.cap)} {a.period}
          </span>
        </div>
        <Meter label="Allowance spoken for this period" max={Number(a.cap)} value={Number(a.used) + Number(a.queued)} />
        <p className="text-muted-foreground text-xs tabular-nums">
          {usdc(a.used)} collected, {usdc(a.queued)} waiting
        </p>
      </div>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-6 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">{a.endsAt ? "Ends" : "Resets"}</dt>
        <dd>{dateTime(a.endsAt ?? a.resetsAt)}</dd>
        <dt className="text-muted-foreground">Wallet</dt>
        <dd>
          <AddressLink address={a.wallet.address} />
        </dd>
        <dt className="text-muted-foreground">Holds</dt>
        <dd className={coversQueued === false ? "text-destructive" : undefined}>
          {balance === null ? "could not be read" : `${usdc(balance)} USDC`}
          {short && `, ${short}`}
        </dd>
      </dl>
    </div>
  );
}
