// Response shapes of the dashboard API (apps/api/src/dashboard.ts). Amounts are decimal strings in USDC.

export type Env = "test" | "live";

export type Settlement = { network: string; mint: string; puller: string } | null;

export type Session = {
  user: { id: string; name: string; email: string; image: string | null };
  org: { id: string; name: string; slug: string; role: string } | null;
  env: Env;
  settlement: Settlement;
  publicUrl: string;
};

export type Payment = {
  id: string;
  customerId: string;
  subscriptionId: string | null;
  invoiceId: string;
  kind: string;
  amount: string;
  signature: string;
  status: string;
  /** "x402" or "mpp" for a request paid on the spot (M4). */
  protocol: string | null;
  wallet: string | null;
  createdAt: string;
};

export type DeliveryState = "pending" | "retrying" | "delivered" | "dead";

export type Delivery = {
  id: string;
  type: string;
  createdAt: string;
  state: DeliveryState;
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
  payload: unknown;
};

export type Overview = {
  customers: number;
  paidSubscribers: number;
  pastDue: number;
  canceling: number;
  runRate30d: string;
  collected30d: string;
  payments30d: number;
  daily: { day: string; amount: string }[];
  usage: { featureId: string; total: string; events: number }[];
  webhooks: { pending: number; failing: number; dead: number };
  webhookEndpoint: string | null;
  recentPayments: Payment[];
  agentPayments30d: { amount: string; count: number; wallets: number };
  activity: { type: string; createdAt: string; state: string; payload: unknown }[];
  usageDaily: UsageDaily;
  setup: Setup;
};

/** What a new organization has done so far, in this environment. */
export type Setup = { key: boolean; config: boolean; plan: boolean; customer: boolean; payment: boolean; webhook: boolean };

export type UsageDaily = { features: string[]; series: { day: string; values: Record<string, string> }[] };

export type CustomerRow = {
  id: string;
  name: string | null;
  email: string | null;
  createdAt: string;
  plans: { planId: string; version: number; name: string; status: string; paid: boolean }[];
};

export type Subscription = {
  id: string;
  planId: string;
  planName: string;
  version: number;
  status: string;
  price: { amount: string; period: string } | null;
  ceiling: string | null;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
  wallet: string | null;
  replacedBy: string | null;
  scheduledChange: { name: string; effectiveAt: string } | null;
  endedReason: string | null;
  autopay: boolean;
  /** `firstCharge` is null when there will be none, because it was cancelled. */
  trial: { endsAt: string; running: boolean; converted: boolean; firstCharge: string | null } | null;
  /** `periodsLeft` is 0 when it has run out; null, like `endsAt`, when it lasts forever. */
  discount: { label: string; periodsLeft: number | null; endsAt: string | null } | null;
};

export type Autopay = {
  planId: string;
  status: string;
  cap: string;
  used: string;
  queued: string;
  remaining: string;
  period: string;
  resetsAt: string;
  endsAt: string | null;
  /** `balance` is null when the chain could not be asked. */
  wallet: { address: string; balance: string | null; coversQueued: boolean | null; coversRemaining: boolean | null };
};

export type Charge = {
  id: string;
  amount: string;
  description: string;
  status: "queued" | "processing" | "retrying" | "succeeded" | "failed" | "voided";
  createdAt: string;
  failure: { reason: string | null; message: string | null; nextRetryAt: string | null } | null;
  payment: { signature: string } | null;
};

export type Balance = { featureId: string; balance: string; granted: string; breakdown: { source: string }[] };

export type Invoice = {
  id: string;
  createdAt: string;
  kind: string;
  total: string;
  status: string;
  lines: { kind: string; featureId?: string | null; quantity?: string | null; amount: string }[];
  payments: { signature: string }[];
};

export type Customer = {
  id: string;
  name: string | null;
  email: string | null;
  subscriptions: Subscription[];
  balances: Balance[];
  invoices: Invoice[];
};

export type UsageEvent = { id?: string; customerId: string; featureId: string; value: string; occurredAt: string; properties?: Record<string, unknown> | null };

export type PlanVersion = {
  planId: string;
  version: number;
  name: string;
  status: string;
  paid: boolean;
  base: string;
  onchainTerms: { amount: string; periodHours: number; ceiling: string; period: string; planId: string; metadataUri: string } | null;
  published: { address: string; owner: string | null; publishedAt: string | null } | null;
};

export type ApiKey = { id: string; env: Env; prefix: string; createdAt: string; revokedAt: string | null };

export type BudgetWindow = "hour" | "day" | "week" | "month" | "total";

export type SpendKey = {
  id: string;
  customerId: string;
  name: string | null;
  prefix: string;
  features: string[] | null;
  maxPerRequest: string | null;
  budget: { amount: string; window: BudgetWindow; spent: string; resetsAt: string | null } | null;
  allowOverage: boolean;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

export type Feature = { id: string; name: string | null; type: "metered" | "credit_system" };

/** An x402 or MPP payment that is not in the ledger yet. */
export type UnresolvedPayment = {
  id: string;
  kind: "topup" | "pay_per_use";
  protocol: "x402" | "mpp";
  status: "pending" | "settled";
  customerId: string | null;
  wallet: string | null;
  featureId: string;
  quantity: string;
  amount: string;
  signature: string | null;
  error: string | null;
  inProgress: boolean;
  createdAt: string;
};

export type AgentReport = {
  packs: number;
  packAmount: string;
  requests: number;
  requestAmount: string;
  wallets: number;
  protocols: { protocol: "x402" | "mpp"; count: number; amount: string }[];
  topWallets: { wallet: string; customerId: string; packs: number; requests: number; amount: string; lastAt: string }[];
  sold: { featureId: string; quantity: string }[];
  spent: { featureId: string; quantity: string; calls: number }[];
  unresolved: UnresolvedPayment[];
  forSale: { topUps: string[]; payPerUse: string[] };
};
