import { cn } from "@/lib/utils";
import { useSession } from "@/dashboard/session";
import type { Env } from "@/lib/types";

/** Test (devnet) or live (mainnet) data: the same switch Stripe and Autumn have. */
export function EnvSwitch() {
  const { env, setEnv } = useSession();
  const option = (value: Env, label: string) => (
    <button
      aria-pressed={env === value}
      className={cn(
        "flex items-center gap-1.5 rounded-md px-3 py-1 font-medium text-xs transition-colors",
        env === value ? (value === "live" ? "bg-primary text-primary-foreground" : "bg-volt text-plum") : "text-muted-foreground hover:text-foreground",
      )}
      onClick={() => setEnv(value)}
      type="button"
    >
      <span className={cn("size-1.5 rounded-[2px]", env === value ? "bg-current" : value === "live" ? "bg-primary" : "bg-volt")} />
      {label}
    </button>
  );
  return (
    <div aria-label="Environment" className="flex rounded-lg border p-0.5" role="group">
      {option("test", "Test")}
      {option("live", "Live")}
    </div>
  );
}
