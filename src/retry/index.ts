// Rate-limit recovery. In production, providers do not go down so much as they return 429. A transport that only
// fails over on a rate-limit burns the whole pool in a spike; the resilient answer is to wait the provider's own
// Retry-After (or an exponential backoff), retry the same model, and only then fail over. This module owns that
// arithmetic. Time is an injectable wait so the policy is deterministic and node-free, and the retry gives a
// rotating dispatch (for example one backed by @takk/keymesh) the chance to present a fresh key before failover.

import { CaduceusError, invariant } from "../errors.js";

/** Tuning for the same-model retry on a rate-limit (429). */
export interface RetryConfig {
  /** How many times to retry the same model on a 429 before failing over. Default 2. */
  readonly maxRetries?: number;
  /** The base delay for exponential backoff when no Retry-After is given, in milliseconds. Default 500. */
  readonly baseDelayMs?: number;
  /** The ceiling on any single wait, in milliseconds. Default 30000. */
  readonly maxDelayMs?: number;
}

/** A fully resolved retry policy, every field present. */
export interface ResolvedRetry {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;

/** Resolve a retry config to a fully specified policy, validating the bounds. */
export function resolveRetry(config: RetryConfig = {}): ResolvedRetry {
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  invariant(
    Number.isInteger(maxRetries) && maxRetries >= 0,
    "INVALID_CONFIG",
    "retry.maxRetries must be a non-negative integer",
  );
  invariant(
    Number.isFinite(baseDelayMs) && baseDelayMs >= 0,
    "INVALID_CONFIG",
    "retry.baseDelayMs must be a non-negative number",
  );
  invariant(
    Number.isFinite(maxDelayMs) && maxDelayMs >= 0,
    "INVALID_CONFIG",
    "retry.maxDelayMs must be a non-negative number",
  );
  return { maxRetries, baseDelayMs, maxDelayMs };
}

/** Whether an HTTP status is the rate-limit signal. */
export function isRateLimitStatus(status: number): boolean {
  return status === 429;
}

/**
 * The wait before the next retry. A provider's Retry-After wins (capped at maxDelay); otherwise an exponential
 * backoff from the base delay, also capped. `attempt` is zero-based, so the first retry waits the base delay.
 */
export function backoffDelay(
  attempt: number,
  retryAfterMs: number | undefined,
  config: ResolvedRetry,
): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, config.maxDelayMs);
  }
  const exponential = config.baseDelayMs * 2 ** attempt;
  return Math.min(exponential, config.maxDelayMs);
}

/** A delay function: resolve after `ms`, or reject if the signal aborts. Injectable so tests use a fake clock. */
export type WaitFn = (ms: number, signal?: AbortSignal) => Promise<void>;

/** The default wait, a Promise around setTimeout that respects an abort signal. */
export const defaultWait: WaitFn = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new CaduceusError("INVALID_STATE", "wait aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new CaduceusError("INVALID_STATE", "wait aborted"));
      },
      { once: true },
    );
  });
