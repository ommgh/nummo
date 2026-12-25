export type ErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "customer_not_found"
  | "customer_delete_blocked"
  | "feature_not_found"
  | "plan_not_found"
  | "lock_not_found"
  | "lock_exists"
  | "lock_expired"
  | "lock_finalized"
  | "version_required"
  | "plan_not_published"
  | "checkout_not_found"
  | "checkout_closed"
  | "wallet_not_ready"
  | "activation_rejected"
  | "plan_change_blocked"
  | "discount_not_available"
  | "trial_not_available"
  | "autopay_not_available"
  | "ceiling_exceeded"
  | "idempotency_conflict"
  | "charge_not_voidable"
  | "topup_not_available"
  | "pay_per_use_not_available"
  | "model_not_found"
  | "portal_not_found"
  | "wrong_wallet"
  | "settlement_unavailable"
  | "not_found"
  | "invalid_config"
  | "invalid_key"
  | "invalid_sign_in"
  | "budget_exceeded"
  | "rate_limited"
  | "claim_not_found"
  | "already_claimed"
  | "not_implemented"
  | "internal";

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  customer_not_found: 404,
  customer_delete_blocked: 409,
  feature_not_found: 404,
  plan_not_found: 404,
  lock_not_found: 404,
  lock_exists: 409,
  lock_expired: 409,
  lock_finalized: 409,
  version_required: 409,
  plan_not_published: 409,
  checkout_not_found: 404,
  checkout_closed: 409,
  wallet_not_ready: 400,
  activation_rejected: 400,
  plan_change_blocked: 409,
  discount_not_available: 409,
  trial_not_available: 409,
  autopay_not_available: 409,
  ceiling_exceeded: 409,
  idempotency_conflict: 409,
  charge_not_voidable: 409,
  topup_not_available: 400,
  pay_per_use_not_available: 400,
  model_not_found: 404,
  portal_not_found: 404,
  wrong_wallet: 400,
  settlement_unavailable: 503,
  not_found: 404,
  invalid_config: 400,
  invalid_key: 401,
  invalid_sign_in: 401,
  // Not 402: agents pay on a 402, and paying does not raise a budget.
  budget_exceeded: 403,
  rate_limited: 429,
  claim_not_found: 404,
  already_claimed: 409,
  not_implemented: 501,
  internal: 500,
};

/** An error with a stable code, rendered as { "error": { "code", "message" } } (doc 04). */
export class NummoError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "NummoError";
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}
