import { useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ArrowSquareOutIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { explorerAddress, explorerTx, short } from "@/lib/format";
import { useSession } from "@/dashboard/session";

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0 space-y-2">
        <h1 className="font-medium text-3xl tracking-[-0.04em] md:text-4xl">{title}</h1>
        {description && <p className="max-w-2xl text-pretty text-muted-foreground text-sm">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

const TONE: Record<string, "ok" | "warn" | "bad" | "muted"> = {
  active: "ok",
  paid: "ok",
  delivered: "ok",
  finalized: "ok",
  confirmed: "ok",
  completed: "ok",
  succeeded: "ok",
  trial: "ok",
  past_due: "bad",
  uncollectible: "bad",
  dead: "bad",
  reverted: "bad",
  failed: "bad",
  canceling: "warn",
  pending: "warn",
  open: "warn",
  retrying: "warn",
  queued: "warn",
  processing: "warn",
  unconfirmed: "warn",
  not_recorded: "bad",
  ended: "muted",
  draft: "muted",
  sunset: "muted",
};

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const tone = TONE[status] ?? "muted";
  return (
    <Badge
      className={cn(
        "gap-1.5 border-none font-normal lowercase",
        tone === "ok" && "bg-success/12 text-success",
        tone === "warn" && "bg-volt/40 text-warning dark:bg-volt/15",
        tone === "bad" && "bg-destructive/10 text-destructive",
        tone === "muted" && "bg-muted text-muted-foreground",
        className,
      )}
      variant="secondary"
    >
      <span className="size-1.5 rounded-full bg-current" />
      {status.replace(/_/g, " ")}
    </Badge>
  );
}

export function TxLink({ signature }: { signature: string }) {
  const { session } = useSession();
  return (
    <a
      className="inline-flex items-center gap-1 font-mono text-muted-foreground text-xs hover:text-primary"
      href={explorerTx(signature, session.settlement?.network)}
      rel="noopener"
      target="_blank"
    >
      {short(signature, 5, 4)}
      <ArrowSquareOutIcon className="size-3" />
    </a>
  );
}

export function AddressLink({ address, className }: { address: string; className?: string }) {
  const { session } = useSession();
  return (
    <a
      className={cn("inline-flex items-center gap-1 font-mono text-xs hover:text-primary", className)}
      href={explorerAddress(address, session.settlement?.network)}
      rel="noopener"
      target="_blank"
    >
      {short(address, 5, 4)}
      <ArrowSquareOutIcon className="size-3" />
    </a>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      aria-label={label}
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
      size="icon-sm"
      variant="ghost"
    >
      {done ? <CheckIcon className="text-success" /> : <CopyIcon />}
    </Button>
  );
}

/** A block of code to paste, with a copy button. */
export function Snippet({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn("relative border bg-muted/30", className)}>
      <pre className="overflow-x-auto p-4 pr-12 text-xs leading-relaxed">{code}</pre>
      <div className="absolute top-2 right-2 rounded-lg bg-card">
        <CopyButton value={code} />
      </div>
    </div>
  );
}

/** How much of a limit is used. Turns red once it is all gone. */
export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div aria-label={label} aria-valuemax={max} aria-valuemin={0} aria-valuenow={Math.min(value, max)} className="h-1.5 bg-muted" role="meter">
      <div className={cn("h-full", pct >= 100 ? "bg-destructive" : "bg-primary")} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Shows a secret that is worth copying before the dialog closes; clicking beside it does not close it. */
export function SecretDialog({ title, description, secret, usage, onClose }: { title: ReactNode; description: ReactNode; secret: string | null; usage?: string; onClose: () => void }) {
  return (
    <Dialog onOpenChange={(o) => !o && onClose()} open={secret !== null}>
      <DialogContent className="*:min-w-0" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="flex items-start gap-2">
            <WarningIcon className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>{description}</span>
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 border bg-muted/30 p-3">
          <code className="min-w-0 flex-1 break-all text-xs">{secret}</code>
          {secret && <CopyButton value={secret} />}
        </div>
        {usage && <pre className="overflow-x-auto border bg-muted/20 p-3 text-[11px] text-muted-foreground">{usage}</pre>}
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Asks before something that cannot be undone. `onConfirm` reports its own errors. */
export function ConfirmDialog({ open, title, children, action, onConfirm, onClose }: { open: boolean; title: ReactNode; children: ReactNode; action: string; onConfirm: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog onOpenChange={(o) => !o && onClose()} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{children}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={onClose} variant="outline">
            Cancel
          </Button>
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onConfirm().finally(() => setBusy(false));
              onClose();
            }}
            variant="destructive"
          >
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function LoadingRows({ rows = 6 }: { rows?: number }) {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton className="h-8 w-full" key={i} />
      ))}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div className="flex items-center gap-3 border border-destructive/30 bg-destructive/5 p-4 text-destructive text-sm">
      <WarningCircleIcon className="size-4 shrink-0" />
      <span className="flex-1">{error.message}</span>
      {onRetry && (
        <Button onClick={onRetry} size="sm" variant="outline">
          Retry
        </Button>
      )}
    </div>
  );
}

export function EmptyNote({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
      {icon && (
        <div className="relative mb-2 grid size-12 place-items-center rounded-[30%] bg-haze text-plum dark:bg-muted dark:text-volt [&_svg]:size-5">
          <svg aria-hidden className="absolute -top-1.5 -right-1.5 size-3.5 text-volt drop-shadow-[0_0_0.5px_var(--color-plum)]" viewBox="0 0 20 20"><path d="M10 0Q12 8 20 10Q12 12 10 20Q8 12 0 10Q8 8 10 0Z" fill="currentColor" /></svg>
          {icon}
        </div>
      )}
      <p className="font-medium text-sm">{title}</p>
      {children && <div className="max-w-md text-pretty text-muted-foreground text-xs leading-relaxed">{children}</div>}
    </div>
  );
}

/** A bordered panel with a title row, in the dashboard-2 style. */
export function Panel({ title, description, actions, children, className }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("border bg-card", className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 md:px-5">
          <div className="min-w-0">
            {title && <h2 className="font-medium text-[15px] tracking-tight">{title}</h2>}
            {description && <p className="text-[13px] text-muted-foreground">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Usdc({ value, className }: { value: string; className?: string }) {
  const n = Number(value);
  return (
    <span className={cn("tabular-nums", className)}>
      {Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 6 }) : value}
      <span className="ml-1 font-mono text-[0.72em] text-muted-foreground tracking-wide">USDC</span>
    </span>
  );
}
