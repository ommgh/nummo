import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { FullPageSpinner } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { setEnv } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { dateTime } from "@/lib/format";
import { AuthLayout } from "./layout";
import { SocialButtons } from "./social";

const STORE = "nummo.claim";

/**
 * The link's token is in the fragment, which never reaches a server. It is kept
 * for this tab, so it survives going to sign in (or to GitHub) and back.
 */
function takeToken(): string {
  const token = window.location.hash.slice(1);
  try {
    if (!token) return sessionStorage.getItem(STORE) ?? "";
    sessionStorage.setItem(STORE, token);
  } catch {
    // Private mode: the token lasts as long as this page.
  }
  return token;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`/agent${path}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => null)) as { error?: { message: string } } | null;
  if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
  return j as T;
}

/** Opened from the link `nummo claim` prints: a person becomes the owner of an organization a coding agent made. */
export function ClaimPage() {
  const [token] = useState(takeToken);
  const [org, setOrg] = useState<{ name: string; createdAt: string } | null>(null);
  const [error, setError] = useState(token ? "" : "Open the whole link your agent gave you, or ask it for a new one with `nummo claim`.");
  const [busy, setBusy] = useState(false);
  const session = authClient.useSession();
  const navigate = useNavigate();

  useEffect(() => {
    if (!token) return;
    // Out of the address bar, so it is not copied or bookmarked by accident.
    window.history.replaceState(window.history.state, "", "/claim");
    post<{ name: string; createdAt: string }>("/claim/preview", { token }).then(setOrg, (e: Error) => setError(e.message));
  }, [token]);

  async function claim() {
    setBusy(true);
    setError("");
    try {
      const { orgId } = await post<{ orgId: string }>("/claim", { token });
      sessionStorage.removeItem(STORE);
      setEnv("test"); // everything the agent made is there
      await authClient.organization.setActive({ organizationId: orgId });
      navigate("/dashboard", { replace: true });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (!org && !error) return <FullPageSpinner />;
  if (!org) {
    return (
      <AuthLayout subtitle={error} title="This link does not work">
        <Button asChild className="h-10" variant="outline">
          <Link to="/dashboard">Go to the dashboard</Link>
        </Button>
      </AuthLayout>
    );
  }
  if (session.isPending) return <FullPageSpinner />;

  return (
    <AuthLayout
      footer={
        !session.data && (
          <>
            Already have an account?{" "}
            <Link className="text-foreground underline underline-offset-4 hover:text-primary" to="/sign-in?next=/claim">
              Sign in
            </Link>
          </>
        )
      }
      subtitle={`A coding agent made this organization on ${dateTime(org.createdAt)}. Take it over to see its customers, plans and usage, and to create live keys.`}
      title={`Claim ${org.name}`}
    >
      {session.data ? (
        <div className="grid gap-4">
          <p className="text-sm">
            You are signed in as <span className="font-medium">{session.data.user.email}</span> and will be the owner.
          </p>
          <p className="text-muted-foreground text-xs leading-relaxed">
            The agent's test key keeps working. Only continue if you asked an agent to set this up; you can revoke its key under API keys.
          </p>
          {error && <p className="text-destructive text-xs">{error}</p>}
          <Button className="h-10" disabled={busy} onClick={() => void claim()}>
            {busy ? "Claiming…" : "Claim this organization"}
          </Button>
          <Button className="h-10" disabled={busy} onClick={() => void authClient.signOut()} variant="ghost">
            Use another account
          </Button>
        </div>
      ) : (
        <SignUp />
      )}
    </AuthLayout>
  );
}

/** Here instead of /sign-up, which would go on to ask a new user to create an organization. */
function SignUp() {
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = (key: keyof typeof form) => ({ id: key, required: true, className: "h-10", value: form[key], onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value }) });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const r = await authClient.signUp.email(form); // the page moves on when the session appears
    setBusy(false);
    if (r.error) setError(r.error.message ?? "Could not create the account");
  }

  return (
    <>
      <SocialButtons next="/claim" />
      <form className="grid gap-4" onSubmit={submit}>
        <div className="grid gap-2">
          <Label htmlFor="name">Your name</Label>
          <Input autoComplete="name" placeholder="Ada Lovelace" {...field("name")} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="email">Work email</Label>
          <Input autoComplete="email" placeholder="you@company.com" type="email" {...field("email")} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="password">Password</Label>
          <Input autoComplete="new-password" minLength={10} type="password" {...field("password")} />
          <p className="text-[11px] text-muted-foreground">At least 10 characters.</p>
        </div>
        {error && <p className="text-destructive text-xs">{error}</p>}
        <Button className="h-10" disabled={busy} type="submit">
          {busy ? "Creating…" : "Create account"}
        </Button>
        <p className="text-[11px] text-muted-foreground">
          By creating an account you agree to the{" "}
          <Link className="underline underline-offset-4 hover:text-foreground" target="_blank" to="/terms">
            Terms
          </Link>{" "}
          and{" "}
          <Link className="underline underline-offset-4 hover:text-foreground" target="_blank" to="/privacy">
            Privacy Policy
          </Link>
          .
        </p>
      </form>
    </>
  );
}
