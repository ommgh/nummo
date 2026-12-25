import { Fragment, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { ArrowClockwiseIcon, CaretRightIcon, WebhooksLogoIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { Delivery, DeliveryState } from "@/lib/types";
import { dateTime, eventLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ConfirmDialog, CopyButton, EmptyNote, ErrorNote, LoadingRows, PageHeader, Panel, SecretDialog, StatusBadge } from "@/dashboard/ui";
import { useCanManage, useSession } from "@/dashboard/session";

type Endpoint = { url: string; createdAt: string };

export function WebhooksPage() {
  const { data, error, reload } = useApi<{ endpoint: Endpoint | null }>("/webhooks");
  const { env } = useSession();
  return (
    <>
      <PageHeader description="nummo tells your server when subscriptions start, renew, fail or end, and when payments land. Retries with backoff; signed with your endpoint secret." title="Webhooks" />
      {error ? (
        <ErrorNote error={error} onRetry={reload} />
      ) : !data ? (
        <LoadingRows />
      ) : (
        <div className="grid grid-cols-1 gap-6">
          <EndpointPanel endpoint={data.endpoint} key={`${env}:${data.endpoint?.createdAt}`} onChange={reload} />
          <Deliveries hasEndpoint={!!data.endpoint} key={env} />
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ the endpoint

function EndpointPanel({ endpoint, onChange }: { endpoint: Endpoint | null; onChange: () => Promise<void> }) {
  const { env } = useSession();
  const canManage = useCanManage();
  const [changing, setChanging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);

  async function toggleSecret() {
    if (secret) return setSecret(null);
    try {
      setSecret((await api<{ secret: string }>("/webhooks/secret", { env })).secret);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function remove() {
    try {
      await api("/webhooks", { method: "DELETE", body: {}, env });
      toast.success("Endpoint removed");
      await onChange();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  const saved = (s: string) => {
    setChanging(false);
    setCreated(s);
  };

  return (
    <Panel title="Endpoint">
      {endpoint ? (
        <div className="grid gap-4 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
            <div className="min-w-0 space-y-1">
              <code className="break-all text-sm">{endpoint.url}</code>
              <p className="text-muted-foreground text-xs">since {dateTime(endpoint.createdAt)}</p>
            </div>
            {canManage && (
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void toggleSecret()} size="sm" variant="outline">
                  {secret ? "Hide secret" : "Show secret"}
                </Button>
                <Button onClick={() => setChanging(true)} size="sm" variant="outline">
                  Change
                </Button>
                <Button onClick={() => setRemoving(true)} size="sm" variant="ghost">
                  Remove
                </Button>
              </div>
            )}
          </div>
          {secret && (
            <div className="flex items-center gap-2 border bg-muted/30 px-3 py-1.5">
              <code className="min-w-0 flex-1 break-all text-xs">{secret}</code>
              <CopyButton label="Copy secret" value={secret} />
            </div>
          )}
        </div>
      ) : canManage ? (
        <div className="space-y-4 px-5 py-4">
          <p className="text-muted-foreground text-sm">No endpoint yet: events are kept, but not sent. An endpoint gets the events from then on; older ones can be resent one by one.</p>
          <EndpointForm onSaved={saved} />
        </div>
      ) : (
        <p className="px-5 py-4 text-muted-foreground text-sm">No endpoint yet: events are kept, but not sent. An owner or admin can set one.</p>
      )}

      <Dialog onOpenChange={setChanging} open={changing}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Change the endpoint</DialogTitle>
            <DialogDescription>The new one gets a new secret, and whatever the old one had not received yet.</DialogDescription>
          </DialogHeader>
          <EndpointForm initial={endpoint?.url} onSaved={saved} />
        </DialogContent>
      </Dialog>
      <ConfirmDialog action="Remove" onClose={() => setRemoving(false)} onConfirm={remove} open={removing} title="Remove the endpoint?">
        Events are still kept, but your server stops hearing about them.
      </ConfirmDialog>
      <SecretDialog
        description="Check each delivery's signature with this secret. You can look it up here again."
        onClose={() => {
          setCreated(null);
          void onChange();
        }}
        secret={created}
        title="Your endpoint is set"
        usage={`NUMMO_WEBHOOK_SECRET=${created ?? ""}`}
      />
    </Panel>
  );
}

function EndpointForm({ initial = "", onSaved }: { initial?: string; onSaved: (secret: string) => void }) {
  const { env } = useSession();
  const [url, setUrl] = useState(initial);
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      onSaved((await api<{ secret: string }>("/webhooks", { method: "PUT", body: { url: url.trim() }, env })).secret);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="grid gap-2" onSubmit={submit}>
      <Label htmlFor="wh-url">URL</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id="wh-url" onChange={(e) => setUrl(e.target.value)} placeholder="https://your.app/webhooks/nummo" required type="url" value={url} />
        <Button disabled={busy || url.trim() === initial} type="submit">
          Save
        </Button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ the delivery log

const PAGE = 25;
const FILTERS: { value: DeliveryState | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "delivered", label: "Delivered" },
  { value: "pending", label: "Pending" },
  { value: "retrying", label: "Retrying" },
  { value: "dead", label: "Dead" },
];

function Deliveries({ hasEndpoint }: { hasEndpoint: boolean }) {
  const { env } = useSession();
  const canManage = useCanManage();
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "";
  // The cursors that led to this page, so that Previous can go back through them.
  const [trail, setTrail] = useState<string[]>([]);
  const cursor = trail.at(-1);
  const { data, error, loading, reload } = useApi<{ events: Delivery[]; nextCursor: string | null }>(
    `/webhooks/deliveries?${new URLSearchParams({ limit: String(PAGE), ...(status ? { status } : {}), ...(cursor ? { cursor } : {}) })}`,
  );
  const [open, setOpen] = useState<string | null>(null);
  const [sending, setSending] = useState<string | null>(null);

  async function resend(e: Delivery) {
    setSending(e.id);
    try {
      await api(`/webhooks/deliveries/${e.id}/resend`, { body: {}, env });
      toast.success("On its way again");
      await reload();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSending(null);
    }
  }

  const note = (e: Delivery) =>
    e.state === "delivered" ? `delivered ${dateTime(e.deliveredAt)}` : e.state === "dead" ? "gave up" : !hasEndpoint ? "waiting for an endpoint" : new Date(e.nextAttemptAt!) <= new Date() ? "due now" : `next try ${dateTime(e.nextAttemptAt)}`;

  return (
    <Panel
      actions={
        <div className="flex max-w-full items-center gap-2">
          <div aria-label="Filter by state" className="flex overflow-x-auto rounded-lg border p-0.5" role="group">
            {FILTERS.map((f) => (
              <button
                aria-pressed={status === f.value}
                className={cn("rounded-md px-2.5 py-1 font-medium text-xs transition-colors", status === f.value ? "bg-secondary text-secondary-foreground" : "text-muted-foreground hover:text-foreground")}
                key={f.value}
                onClick={() => {
                  setTrail([]);
                  setParams(f.value ? { status: f.value } : {}, { replace: true });
                }}
                type="button"
              >
                {f.label}
              </button>
            ))}
          </div>
          <Button aria-label="Refresh" disabled={loading} onClick={() => void reload()} size="icon-sm" variant="ghost">
            <ArrowClockwiseIcon />
          </Button>
        </div>
      }
      title="Deliveries"
    >
      {error ? (
        <div className="p-4">
          <ErrorNote error={error} onRetry={reload} />
        </div>
      ) : !data ? (
        <LoadingRows />
      ) : data.events.length === 0 ? (
        <EmptyNote icon={<WebhooksLogoIcon />} title={status ? "No events in this state" : "No events yet"}>
          {!status && "Events appear when subscriptions, invoices, payments or balances change."}
        </EmptyNote>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="ps-5">Event</TableHead>
              <TableHead>When</TableHead>
              <TableHead>State</TableHead>
              <TableHead className="text-right">Attempts</TableHead>
              <TableHead>Details</TableHead>
              <TableHead className="pe-5 text-right" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.events.map((e) => (
              <Fragment key={e.id}>
                <TableRow className="h-14 cursor-pointer" onClick={() => setOpen(open === e.id ? null : e.id)}>
                  <TableCell className="ps-5">
                    <button aria-expanded={open === e.id} className="flex items-center gap-2 text-left" type="button">
                      <CaretRightIcon className={cn("size-3 shrink-0 text-muted-foreground transition-transform", open === e.id && "rotate-90")} />
                      <span>
                        {eventLabel(e.type)}
                        <span className="block font-mono text-[11px] text-muted-foreground">{e.type}</span>
                      </span>
                    </button>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{dateTime(e.createdAt)}</TableCell>
                  <TableCell>
                    <StatusBadge status={e.state} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{e.attempts}</TableCell>
                  <TableCell className="max-w-72 text-muted-foreground text-xs">
                    <div className="truncate">{note(e)}</div>
                    {e.lastError && <div className="truncate font-mono text-[11px]">{e.lastError}</div>}
                  </TableCell>
                  <TableCell className="pe-5 text-right">
                    {canManage && hasEndpoint && (
                      <Button
                        disabled={sending === e.id}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void resend(e);
                        }}
                        size="sm"
                        variant="ghost"
                      >
                        Resend
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
                {open === e.id && (
                  <TableRow>
                    <TableCell className="bg-muted/20 p-0" colSpan={6}>
                      <pre className="max-h-72 overflow-auto p-4 text-xs leading-relaxed">{`evt_${e.id}\n${JSON.stringify(e.payload, null, 2)}`}</pre>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
      {data && (trail.length > 0 || data.nextCursor) && (
        <div className="flex items-center justify-between border-t px-5 py-3 text-muted-foreground text-xs">
          <span>Page {trail.length + 1}, newest first</span>
          <div className="flex gap-2">
            <Button disabled={trail.length === 0} onClick={() => setTrail(trail.slice(0, -1))} size="sm" variant="outline">
              Previous
            </Button>
            <Button disabled={!data.nextCursor} onClick={() => setTrail([...trail, data.nextCursor!])} size="sm" variant="outline">
              Next
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}
