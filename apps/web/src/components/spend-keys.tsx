import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { PlusIcon, RobotIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { BudgetWindow, Feature, SpendKey } from "@/lib/types";
import { ago, customerLabel, date, dateTime, num } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ConfirmDialog, EmptyNote, ErrorNote, LoadingRows, Meter, Panel, SecretDialog, StatusBadge } from "@/dashboard/ui";
import { useCanManage, useSession } from "@/dashboard/session";

const LIMIT = 100;

const PER: Record<BudgetWindow, string> = { hour: "per hour", day: "per day", week: "per week", month: "per month", total: "in total" };

const statusOf = (k: SpendKey) => (k.revokedAt ? "revoked" : k.expiresAt && new Date(k.expiresAt) <= new Date() ? "expired" : "active");

/** The keys agents spend balances with: one customer's, or everyone's when `customerId` is left out. */
export function SpendKeys({ customerId }: { customerId?: string }) {
  const { data, error, reload } = useApi<{ keys: SpendKey[] }>(`/spend-keys?${new URLSearchParams({ limit: String(LIMIT), ...(customerId ? { customerId } : {}) })}`);
  const canManage = useCanManage();
  const { env } = useSession();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<SpendKey | null>(null);

  async function revoke() {
    try {
      await api(`/spend-keys/${revoking!.id}/revoke`, { body: {}, env });
      toast.success("Key revoked");
      reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Panel
      actions={
        customerId &&
        canManage && (
          <Button onClick={() => setCreating(true)} size="sm" variant="outline">
            <PlusIcon /> New spend key
          </Button>
        )
      }
      description={
        customerId
          ? "For this customer's agents, teammates or jobs. A key spends their balance, within its own limits."
          : data?.keys.length === LIMIT
            ? `The newest ${LIMIT}. A customer's page has all of theirs.`
            : "What agents spend a customer's balance with. Create them on a customer's page."
      }
      title="Spend keys"
    >
      {error ? (
        <div className="p-4">
          <ErrorNote error={error} onRetry={reload} />
        </div>
      ) : !data ? (
        <LoadingRows rows={3} />
      ) : data.keys.length === 0 ? (
        <EmptyNote icon={<RobotIcon />} title="No spend keys yet">
          An agent gets one when it buys credits from your creditStore. You can also make one yourself, with a budget.
        </EmptyNote>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="ps-5">Key</TableHead>
              {!customerId && <TableHead>Customer</TableHead>}
              <TableHead>Features</TableHead>
              <TableHead>Budget</TableHead>
              <TableHead className="text-right">Per request</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="pe-5 text-right" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.keys.map((k) => {
              const status = statusOf(k);
              return (
                <TableRow className={cn("h-14", status !== "active" && "text-muted-foreground")} key={k.id}>
                  <TableCell className="ps-5">
                    <div className="max-w-48 truncate font-medium">{k.name ?? "Unnamed"}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{k.prefix}…</div>
                  </TableCell>
                  {!customerId && (
                    <TableCell className="max-w-40 truncate">
                      <Link className="hover:text-primary" to={`/dashboard/customers/${encodeURIComponent(k.customerId)}`}>
                        {customerLabel(k.customerId)}
                      </Link>
                    </TableCell>
                  )}
                  <TableCell className="max-w-44 whitespace-normal">{k.features?.join(", ") ?? "any"}</TableCell>
                  <TableCell className="min-w-40">
                    {k.budget ? <Budget budget={k.budget} live={status === "active"} /> : <span className="text-muted-foreground">no limit</span>}
                    {k.allowOverage && <div className="mt-1 text-[11px] text-muted-foreground">may run into overage</div>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{k.maxPerRequest ? num(k.maxPerRequest) : <span className="text-muted-foreground">no limit</span>}</TableCell>
                  <TableCell className="text-muted-foreground">{k.lastUsedAt ? ago(k.lastUsedAt) : "never"}</TableCell>
                  <TableCell className="text-muted-foreground">{k.expiresAt ? date(k.expiresAt) : "never"}</TableCell>
                  <TableCell>
                    <StatusBadge status={status} />
                  </TableCell>
                  <TableCell className="pe-5 text-right">
                    {canManage && status === "active" && (
                      <Button onClick={() => setRevoking(k)} size="sm" variant="ghost">
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {customerId && (
        <Dialog onOpenChange={setCreating} open={creating}>
          <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-md">
            <CreateForm
              customerId={customerId}
              onCreated={(key) => {
                setCreating(false);
                setCreated(key);
                reload();
              }}
            />
          </DialogContent>
        </Dialog>
      )}
      <SecretDialog
        description="Copy it now and give it to the agent. It is shown once; we only keep its hash."
        onClose={() => setCreated(null)}
        secret={created}
        title="The new spend key"
        usage={`Authorization: Bearer ${created ?? ""}`}
      />
      <ConfirmDialog action="Revoke" onClose={() => setRevoking(null)} onConfirm={revoke} open={!!revoking} title={`Revoke ${revoking?.name ?? `${revoking?.prefix}…`}?`}>
        Calls with this key are refused straight away. The balance of {revoking?.customerId} stays as it is.
      </ConfirmDialog>
    </Panel>
  );
}

function Budget({ budget: b, live }: { budget: NonNullable<SpendKey["budget"]>; live: boolean }) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 tabular-nums">
        <span>
          {num(b.spent)} <span className="text-muted-foreground text-xs">/ {num(b.amount)}</span>
        </span>
        <span className="text-[11px] text-muted-foreground" title={live && b.resetsAt ? `Starts again ${dateTime(b.resetsAt)}` : undefined}>
          {PER[b.window]}
        </span>
      </div>
      <Meter label="Budget used" max={Number(b.amount)} value={Number(b.spent)} />
    </div>
  );
}

function CreateForm({ customerId, onCreated }: { customerId: string; onCreated: (key: string) => void }) {
  const { env } = useSession();
  const { data, error } = useApi<{ features: Feature[] }>("/features");
  const [name, setName] = useState("");
  const [features, setFeatures] = useState<string[]>([]);
  const [maxPerRequest, setMaxPerRequest] = useState("");
  const [amount, setAmount] = useState("");
  const [window, setWindow] = useState<BudgetWindow>("day");
  const [expires, setExpires] = useState("");
  const [allowOverage, setAllowOverage] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ key: string }>(`/customers/${encodeURIComponent(customerId)}/spend-keys`, {
        env,
        body: {
          name: name.trim() || null,
          features: features.length ? features : null,
          maxPerRequest: maxPerRequest.trim() || null,
          budget: amount.trim() ? { amount: amount.trim(), window } : null,
          // The whole of the chosen day, where the merchant is.
          expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null,
          allowOverage,
        },
      });
      onCreated(r.key);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string) => setFeatures((f) => (f.includes(id) ? f.filter((x) => x !== id) : [...f, id]));
  return (
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>New spend key</DialogTitle>
        <DialogDescription>
          It can spend the balance of {customerId}. Limits count credits for features that draw from a credit system. They cannot be changed later; make a new key instead.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="sk-name">Name</Label>
        <Input id="sk-name" maxLength={200} onChange={(e) => setName(e.target.value)} placeholder="research agent" value={name} />
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-2 font-medium text-sm leading-none">
          Features <span className="font-normal text-muted-foreground text-xs">none chosen means any</span>
        </legend>
        {error ? (
          <p className="text-destructive text-xs">{error.message}</p>
        ) : (
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
            {data?.features.map((f) => (
              <button
                aria-pressed={features.includes(f.id)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs transition-colors",
                  features.includes(f.id) ? "border-primary bg-primary text-primary-foreground" : "border-input text-muted-foreground hover:text-foreground",
                )}
                key={f.id}
                onClick={() => toggle(f.id)}
                type="button"
              >
                {f.id}
              </button>
            ))}
            {data?.features.length === 0 && <p className="text-muted-foreground text-xs">No metered features yet. Push a pricing config first.</p>}
          </div>
        )}
      </fieldset>
      <div className="grid grid-cols-[1fr_auto] items-end gap-2">
        <div className="grid gap-2">
          <Label htmlFor="sk-budget">Budget</Label>
          <Input id="sk-budget" inputMode="decimal" onChange={(e) => setAmount(e.target.value)} placeholder="no limit" value={amount} />
        </div>
        <Select onValueChange={(v) => setWindow(v as BudgetWindow)} value={window}>
          <SelectTrigger aria-label="Budget window" className="w-32 data-[size=default]:h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(PER).map(([w, label]) => (
              <SelectItem key={w} value={w}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="sk-max">Most per request</Label>
          <Input id="sk-max" inputMode="decimal" onChange={(e) => setMaxPerRequest(e.target.value)} placeholder="no limit" value={maxPerRequest} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="sk-expires">Last day</Label>
          <Input id="sk-expires" min={new Date().toLocaleDateString("en-CA")} onChange={(e) => setExpires(e.target.value)} type="date" value={expires} />
        </div>
      </div>
      <label className="flex items-start gap-2.5 text-sm">
        <input checked={allowOverage} className="mt-0.5 size-4 accent-primary" onChange={(e) => setAllowOverage(e.target.checked)} type="checkbox" />
        <span>
          Allow overage
          <span className="block text-muted-foreground text-xs">Let it go on into usage billed on the customer's plan once the balance is gone.</span>
        </span>
      </label>
      <DialogFooter>
        <Button disabled={busy} type="submit">
          Create key
        </Button>
      </DialogFooter>
    </form>
  );
}
