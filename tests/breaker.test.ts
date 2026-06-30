import { describe, expect, it } from "vitest";
import { BreakerRegistry, CircuitBreaker } from "../src/breaker/index.js";
import { modelId } from "../src/provider/index.js";

describe("CircuitBreaker", () => {
  it("trips open after the failure threshold", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 100 });
    expect(breaker.stateAt(0)).toBe("closed");
    breaker.onFailure(0);
    expect(breaker.stateAt(0)).toBe("closed");
    breaker.onFailure(0);
    expect(breaker.stateAt(0)).toBe("open");
    expect(breaker.allow(0)).toBe(false);
  });

  it("goes half-open after the cooldown and closes on a successful probe", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 100 });
    breaker.onFailure(0);
    expect(breaker.stateAt(50)).toBe("open");
    expect(breaker.stateAt(100)).toBe("half-open");
    expect(breaker.allow(100)).toBe(true);
    breaker.onSuccess();
    expect(breaker.stateAt(100)).toBe("closed");
  });

  it("re-opens when a half-open probe fails", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 100 });
    breaker.onFailure(0);
    expect(breaker.stateAt(100)).toBe("half-open");
    breaker.onFailure(100);
    expect(breaker.stateAt(100)).toBe("open");
    expect(breaker.stateAt(200)).toBe("half-open");
  });

  it("resets a closed breaker on success", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 10 });
    breaker.onFailure(0);
    breaker.onFailure(0);
    breaker.onSuccess();
    breaker.onFailure(0);
    expect(breaker.stateAt(0)).toBe("closed");
  });

  it("exposes a snapshot and can be reset", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 100 });
    breaker.onFailure(5);
    const snapshot = breaker.snapshot(5);
    expect(snapshot.state).toBe("open");
    expect(snapshot.openedAt).toBe(5);
    expect(snapshot.failures).toBe(1);
    breaker.reset();
    expect(breaker.stateAt(5)).toBe("closed");
  });

  it("validates its configuration", () => {
    expect(() => new CircuitBreaker({ failureThreshold: 0 })).toThrowError(/failureThreshold/);
    expect(() => new CircuitBreaker({ cooldownMs: -1 })).toThrowError(/cooldownMs/);
  });
});

describe("BreakerRegistry", () => {
  it("creates a breaker per model lazily and returns the same instance", () => {
    const registry = new BreakerRegistry({ failureThreshold: 1 });
    const a = registry.get(modelId("gpt"));
    const b = registry.get(modelId("gpt"));
    expect(a).toBe(b);
  });

  it("snapshots and resets all created breakers", () => {
    const registry = new BreakerRegistry({ failureThreshold: 1, cooldownMs: 100 });
    registry.get(modelId("gpt")).onFailure(0);
    registry.get(modelId("flash"));
    const snapshot = registry.snapshot(0);
    expect(snapshot["gpt"]?.state).toBe("open");
    expect(snapshot["flash"]?.state).toBe("closed");
    registry.reset();
    expect(registry.snapshot(0)["gpt"]?.state).toBe("closed");
  });
});
