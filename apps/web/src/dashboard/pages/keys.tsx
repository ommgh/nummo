import { useState } from "react";
import { toast } from "sonner";
import { KeyIcon, PlusIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useApi } from "@/hooks/use-api";
import { api } from "@/lib/api";
import type { ApiKey } from "@/lib/types";
import { dateTime } from "@/lib/format";
import { ConfirmDialog, EmptyNote, ErrorNote, LoadingRows, PageHeader, Panel, SecretDialog, StatusBadge } from "@/dashboard/ui";
import { useCanManage, useSession } from "@/dashboard/session";

export function KeysPage() {
  const { data, error, reload } = useApi<{ keys: ApiKey[] }>("/keys");
  const { env, session } = useSession();
  const [created, setCreated] = useState<{ key: string; env: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const canManage = useCanManage();

  async function create() {
    setBusy(true);
    try {
      const r = await api<{ key: string; env: string }>("/keys", { body: { env } });
      setCreated(r);
      reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    try {
      await api(`/keys/${revoking!.id}/revoke`, { body: {} });
      toast.success("Key revoked");
      reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <>
      <PageHeader
        actions={
          canManage && (
            <Button disabled={busy} onClick={() => void create()}>
              <PlusIcon /> New {env} key
            </Button>
          )
        }
        description="Secret keys for your server. Test keys see devnet data, live keys mainnet. Keep them out of browsers and repositories."
        title="API keys"
      />
      {error ? (
        <ErrorNote error={error} onRetry={reload} />
      ) : !data ? (
        <LoadingRows />
      ) : (
        <Panel title={`${data.keys.filter((k) => !k.revokedAt).length} active`}>
          {data.keys.length === 0 ? (
            <EmptyNote icon={<KeyIcon />} title="No keys yet">
              Create a test key to start on devnet.
            </EmptyNote>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-5">Key</TableHead>
                    <TableHead>Environment</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="pe-5 text-right" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.keys.map((k) => (
                    <TableRow className="h-12" key={k.id}>
                      <TableCell className="ps-5 font-mono text-xs">{k.prefix}…</TableCell>
                      <TableCell>
                        <span className={k.env === "live" ? "text-success" : "text-warning"}>{k.env === "live" ? "live · mainnet" : "test · devnet"}</span>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{dateTime(k.createdAt)}</TableCell>
                      <TableCell>{k.revokedAt ? <StatusBadge status="revoked" /> : <StatusBadge status="active" />}</TableCell>
                      <TableCell className="pe-5 text-right">
                        {!k.revokedAt && canManage && (
                          <Button onClick={() => setRevoking(k)} size="sm" variant="ghost">
                            Revoke
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </Panel>
      )}
      <SecretDialog
        description="Copy it now. It is shown once; we only keep its hash."
        onClose={() => setCreated(null)}
        secret={created?.key ?? null}
        title={`Your new ${created?.env ?? env} key`}
        usage={`NUMMO_SECRET_KEY=${created?.key ?? ""}\nNUMMO_API_URL=${session.publicUrl}`}
      />
      <ConfirmDialog action="Revoke" onClose={() => setRevoking(null)} onConfirm={revoke} open={!!revoking} title={`Revoke ${revoking?.prefix}…?`}>
        Requests with this key stop working straight away.
      </ConfirmDialog>
    </>
  );
}
