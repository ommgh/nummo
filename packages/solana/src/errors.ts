/**
 * Turning RPC and program errors into the reasons doc 03 acts on.
 *
 * Custom error codes come from the Subscriptions program (100 and up) or from
 * the SPL Token program it calls for the transfer (small numbers).
 */

import {
  getSolanaErrorFromTransactionError,
  isSolanaError,
  type SolanaError,
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SOLANA_ERROR__JSON_RPC__INVALID_REQUEST,
  SOLANA_ERROR__JSON_RPC__METHOD_NOT_FOUND,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_IN_USE,
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__CLUSTER_MAINTENANCE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
  SOLANA_ERROR__TRANSACTION_ERROR__INVALID_ACCOUNT_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__PROGRAM_EXECUTION_TEMPORARILY_RESTRICTED,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_ACCOUNT_DATA_BLOCK_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_ACCOUNT_DATA_TOTAL_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_ACCOUNT_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_BLOCK_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_VOTE_COST_LIMIT,
} from "@solana/kit";
import type { ChainError, ChainErrorKind } from "./types.ts";

/** Subscriptions program and SPL Token custom error codes we act on. */
export const ERROR_CODES = {
  // SPL Token, from the transfer the program performs.
  TOKEN_INSUFFICIENT_FUNDS: 1,
  TOKEN_ACCOUNT_FROZEN: 17,
  // Subscriptions program.
  INVALID_TOKEN_ACCOUNT: 110,
  DELEGATION_EXPIRED: 128,
  INVALID_AMOUNT: 129,
  UNAUTHORIZED: 130,
  STALE_SUBSCRIPTION_AUTHORITY: 136,
  AMOUNT_EXCEEDS_PERIOD_LIMIT: 400,
  PLAN_SUNSET: 500,
  PLAN_EXPIRED: 501,
  UNAUTHORIZED_DESTINATION: 506,
  SUBSCRIPTION_CANCELLED: 508,
  SUBSCRIPTION_NOT_CANCELLED: 510,
  PLAN_CLOSED: 516,
  ALREADY_SUBSCRIBED: 517,
} as const;

export function kindForCode(code: number): ChainErrorKind {
  switch (code) {
    case ERROR_CODES.TOKEN_INSUFFICIENT_FUNDS:
      return "insufficient_funds";
    case ERROR_CODES.TOKEN_ACCOUNT_FROZEN:
      return "account_frozen";
    case ERROR_CODES.AMOUNT_EXCEEDS_PERIOD_LIMIT:
      return "ceiling_reached";
    case ERROR_CODES.SUBSCRIPTION_CANCELLED:
    case ERROR_CODES.DELEGATION_EXPIRED:
      return "subscription_cancelled";
    case ERROR_CODES.PLAN_EXPIRED:
    case ERROR_CODES.PLAN_CLOSED:
      return "plan_expired";
    case ERROR_CODES.STALE_SUBSCRIPTION_AUTHORITY:
      return "stale_authority";
    case ERROR_CODES.UNAUTHORIZED:
    case ERROR_CODES.UNAUTHORIZED_DESTINATION:
      return "unauthorized";
    default:
      return "unknown";
  }
}

export function chainError(kind: ChainErrorKind, message: string, code: number | null = null): ChainError {
  return { kind, code, message };
}

/** Find a custom program error code anywhere in an error chain or a status `err` object. */
export function customCode(err: unknown): number | undefined {
  const seen = new Set<unknown>();
  const walk = (e: unknown): number | undefined => {
    if (!e || typeof e !== "object" || seen.has(e)) return;
    seen.add(e);
    const o = e as Record<string, unknown>;
    const ctx = o.context as Record<string, unknown> | undefined;
    if (typeof ctx?.code === "number" && typeof ctx?.index === "number") return ctx.code;
    if (o.Custom !== undefined) return Number(o.Custom);
    for (const v of Object.values(o)) {
      const r = walk(v);
      if (r !== undefined) return r;
    }
    return walk(o.cause);
  };
  return walk(err);
}

/** Transaction errors that say nothing about the customer: our fee payer, our blockhash, or a busy cluster. */
const TRANSIENT_CODES: ReadonlySet<number> = new Set([
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_IN_USE,
  // The fee payer has never held SOL, has too little, or is not a plain wallet.
  SOLANA_ERROR__TRANSACTION_ERROR__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
  SOLANA_ERROR__TRANSACTION_ERROR__INVALID_ACCOUNT_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__CLUSTER_MAINTENANCE,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_BLOCK_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_ACCOUNT_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_MAX_VOTE_COST_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_ACCOUNT_DATA_BLOCK_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__WOULD_EXCEED_ACCOUNT_DATA_TOTAL_LIMIT,
  SOLANA_ERROR__TRANSACTION_ERROR__PROGRAM_EXECUTION_TEMPORARILY_RESTRICTED,
  // The RPC endpoint, whatever its HTTP status: rate limits, bad gateways, a rejected API key.
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
]);

/** JSON-RPC errors that mean we asked wrongly, not that the node is in trouble. */
const OUR_REQUEST_CODES: ReadonlySet<number> = new Set([
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SOLANA_ERROR__JSON_RPC__INVALID_REQUEST,
  SOLANA_ERROR__JSON_RPC__METHOD_NOT_FOUND,
]);

/**
 * For errors that carry no code: a plain Error from elsewhere, or a socket that
 * failed under fetch. Never enough alone, because kit strips its messages to
 * codes under NODE_ENV=production.
 */
const TRANSIENT_WORDS =
  /InsufficientFundsFor(Fee|Rent)|Blockhash ?not ?found|AccountNotFound|AlreadyProcessed|WouldExceed|TooManyRequests|\(429\)|fetch failed|timed? ?out|aborted|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up/i;

/** Every kit error in a chain of causes, outermost first. A signature status `err` is decoded into one. */
function solanaErrors(err: unknown): SolanaError[] {
  const out: SolanaError[] = [];
  const seen = new Set<unknown>();
  let e: unknown = err;
  if (e !== null && e !== undefined && !(e instanceof Error)) {
    try {
      e = getSolanaErrorFromTransactionError(e as Parameters<typeof getSolanaErrorFromTransactionError>[0]);
    } catch {
      return out;
    }
  }
  while (e && typeof e === "object" && !seen.has(e)) {
    seen.add(e);
    if (isSolanaError(e)) out.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

/** The cluster already has this exact transaction. Whether it succeeded is a question for its signature status. */
export function isAlreadyProcessed(err: unknown): boolean {
  return solanaErrors(err).some((e) => e.context.__code === SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED);
}

/**
 * Creating an account with a fee payer that is short of SOL fails inside the
 * System program with custom error 1, the same number SPL Token uses for a
 * wallet short of USDC. The preflight logs tell them apart.
 */
function payerShortOfRent(errors: SolanaError[]): boolean {
  return errors.some((e) => {
    const logs = (e.context as { logs?: unknown }).logs;
    return Array.isArray(logs) && logs.some((l) => /Transfer: insufficient lamports/.test(String(l)));
  });
}

/**
 * Classify a transaction error: a SolanaError thrown by RPC (a preflight failure
 * wraps the reason in its cause), or the `err` field of a signature status.
 */
export function classify(err: unknown): ChainError {
  const message = describe(err);
  const errors = solanaErrors(err);
  const code = customCode(err);
  if (code !== undefined) {
    if (code === ERROR_CODES.TOKEN_INSUFFICIENT_FUNDS && payerShortOfRent(errors)) return chainError("transient", message, code);
    return chainError(kindForCode(code), message, code);
  }
  for (const e of errors) {
    const c = e.context.__code as number;
    // The preflight wrapper itself says nothing; its cause does.
    if (c === SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE) continue;
    if (TRANSIENT_CODES.has(c)) return chainError("transient", message);
    if (c < 0 && !OUR_REQUEST_CODES.has(c)) return chainError("transient", message); // JSON-RPC server errors
  }
  if (errors.length === 0 && (TRANSIENT_WORDS.test(message) || isTimeout(err))) return chainError("transient", message);
  return chainError("unknown", message);
}

const isTimeout = (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause ? `${err.message} (${describe(cause)})` : err.message;
  }
  try {
    return JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return String(err);
  }
}
