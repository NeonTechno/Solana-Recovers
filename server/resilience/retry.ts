/**
 * Bounded, jittered retry for TRANSIENT failures only.
 *
 * Rules (docs/ERROR_HANDLING.md):
 *  - Bounded: at most `attempts` executions, then the last error propagates.
 *  - Exponential backoff with FULL JITTER: delay = random(0, min(cap, base * 2^attempt)).
 *  - The `retryOn` predicate decides what is transient. Invalid input,
 *    authorization failures, deterministic program errors and user rejections
 *    must never be retried (they are deterministic — retrying cannot help).
 *  - Idempotency: callers must only pass operations whose repetition is safe.
 *    Read-only RPC reads qualify; transaction submission does NOT (an unknown
 *    submission outcome must be reconciled, never blindly repeated).
 */

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryOn?: (error: unknown) => boolean;
  /** injectable for deterministic tests */
  sleep?: (ms: number) => Promise<void>;
}

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function isTransientHttpStatus(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  return status === 429 || (typeof status === "number" && status >= 500);
}

export function delayWithJitter(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(Math.random() * exponential);
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 100;
  const maxDelayMs = options.maxDelayMs ?? 2_000;
  const retryOn = options.retryOn ?? isTransientHttpStatus;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !retryOn(error)) break;
      await sleep(delayWithJitter(attempt, baseDelayMs, maxDelayMs));
    }
  }
  throw lastError;
}
