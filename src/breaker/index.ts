// Per-model circuit breakers, the resilience the gateway hides. A breaker tracks one model's recent failures and
// trips open after a threshold so the router stops sending it traffic and fails over to the next candidate. After
// a cooldown it goes half-open and lets a single probe through: a success closes it, a failure re-opens it. Time
// is injected as a millisecond clock so the state machine is deterministic and the module stays node-free.

import { invariant } from "../errors.js";
import type { BreakerState, ModelId } from "../types.js";

/** Tuning for a circuit breaker. */
export interface BreakerConfig {
  /** Consecutive failures that trip a closed breaker open. Default 3. */
  readonly failureThreshold?: number;
  /** Milliseconds an open breaker waits before going half-open to probe. Default 30000. */
  readonly cooldownMs?: number;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;

/** A serializable view of a breaker's state at a moment in time. */
export interface BreakerSnapshot {
  readonly state: BreakerState;
  readonly failures: number;
  readonly openedAt: number;
}

/** One model's circuit breaker: a closed, open, half-open state machine over an injected clock. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private tripped = false;
  readonly failureThreshold: number;
  readonly cooldownMs: number;

  constructor(config: BreakerConfig = {}) {
    this.failureThreshold = config.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = config.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    invariant(
      Number.isInteger(this.failureThreshold) && this.failureThreshold > 0,
      "INVALID_CONFIG",
      "failureThreshold must be a positive integer",
    );
    invariant(
      Number.isFinite(this.cooldownMs) && this.cooldownMs >= 0,
      "INVALID_CONFIG",
      "cooldownMs must be a non-negative number",
    );
  }

  /** The breaker's state at a given time: an open breaker reads as half-open once its cooldown has elapsed. */
  stateAt(now: number): BreakerState {
    if (!this.tripped) {
      return "closed";
    }
    return now >= this.openedAt + this.cooldownMs ? "half-open" : "open";
  }

  /** Whether a call may proceed: blocked only while fully open. */
  allow(now: number): boolean {
    return this.stateAt(now) !== "open";
  }

  /** Record a successful call: the breaker closes and the failure count resets. */
  onSuccess(): void {
    this.failures = 0;
    this.tripped = false;
    this.openedAt = 0;
  }

  /** Record a failed call: a half-open probe re-opens immediately; a closed breaker trips at the threshold. */
  onFailure(now: number): void {
    const state = this.stateAt(now);
    if (state === "half-open" || state === "open") {
      this.tripped = true;
      this.openedAt = now;
      this.failures = this.failureThreshold;
      return;
    }
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.tripped = true;
      this.openedAt = now;
    }
  }

  /** A serializable snapshot of the breaker at a given time. */
  snapshot(now: number): BreakerSnapshot {
    return { state: this.stateAt(now), failures: this.failures, openedAt: this.openedAt };
  }

  /** Reset to a fully closed breaker. */
  reset(): void {
    this.failures = 0;
    this.tripped = false;
    this.openedAt = 0;
  }
}

/** A pool of circuit breakers keyed by model id, each created lazily with a shared default config. */
export class BreakerRegistry {
  private readonly byModel = new Map<ModelId, CircuitBreaker>();

  constructor(private readonly config: BreakerConfig = {}) {}

  /** The breaker for a model, created on first access. */
  get(id: ModelId): CircuitBreaker {
    let breaker = this.byModel.get(id);
    if (breaker === undefined) {
      breaker = new CircuitBreaker(this.config);
      this.byModel.set(id, breaker);
    }
    return breaker;
  }

  /** A snapshot of every breaker that has been created, keyed by model id. */
  snapshot(now: number): Record<string, BreakerSnapshot> {
    const out: Record<string, BreakerSnapshot> = {};
    for (const [id, breaker] of this.byModel) {
      out[id] = breaker.snapshot(now);
    }
    return out;
  }

  /** Reset every breaker to closed. */
  reset(): void {
    for (const breaker of this.byModel.values()) {
      breaker.reset();
    }
  }
}
