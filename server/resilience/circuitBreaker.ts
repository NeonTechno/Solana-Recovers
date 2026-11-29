/**
 * A minimal dependency-free circuit breaker for unstable external providers
 * (Solana RPC, the AI provider).
 *
 * States:
 *  - closed:    calls pass through; failures are counted.
 *  - open:      calls fail fast with BreakerOpenError until resetTimeoutMs
 *               elapses; no traffic reaches the provider.
 *  - half_open: one probe call is allowed through; success closes the breaker,
 *               failure re-opens it.
 *
 * The breaker NEVER retries and NEVER fabricates a result: it only decides
 * whether an operation may be attempted.
 */

export class BreakerOpenError extends Error {
  readonly name: string;

  constructor(breakerName: string) {
    super(`circuit breaker "${breakerName}" is open`);
    this.name = "BreakerOpenError";
  }
}

export interface CircuitBreakerOptions {
  name: string;
  /** consecutive failures before the breaker opens */
  failureThreshold?: number;
  /** how long the breaker stays open before allowing one probe */
  resetTimeoutMs?: number;
}

export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerSnapshot {
  name: string;
  state: BreakerState;
  consecutiveFailures: number;
  lastFailureAt: number | null;
}

export class CircuitBreaker {
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private state: BreakerState = "closed";
  private consecutiveFailures = 0;
  private lastFailureAt: number | null = null;
  private openedAt = 0;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000;
  }

  snapshot(): BreakerSnapshot {
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      lastFailureAt: this.lastFailureAt,
    };
  }

  private tryTransitionToHalfOpen(): void {
    if (this.state === "open" && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      this.state = "half_open";
    }
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    this.tryTransitionToHalfOpen();
    if (this.state === "open") {
      throw new BreakerOpenError(this.name);
    }
    try {
      const result = await operation();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    this.lastFailureAt = Date.now();
    if (this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = Date.now();
    }
  }
}
