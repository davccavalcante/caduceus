import { describe, expect, it } from "vitest";
import { backoffDelay, defaultWait, isRateLimitStatus, resolveRetry } from "../src/retry/index.js";

describe("resolveRetry", () => {
  it("applies the defaults", () => {
    expect(resolveRetry()).toEqual({ maxRetries: 2, baseDelayMs: 500, maxDelayMs: 30_000 });
  });

  it("validates the bounds", () => {
    expect(() => resolveRetry({ maxRetries: -1 })).toThrowError(/maxRetries/);
    expect(() => resolveRetry({ maxRetries: 1.5 })).toThrowError(/maxRetries/);
    expect(() => resolveRetry({ baseDelayMs: -1 })).toThrowError(/baseDelayMs/);
    expect(() => resolveRetry({ maxDelayMs: Number.NaN })).toThrowError(/maxDelayMs/);
  });
});

describe("isRateLimitStatus", () => {
  it("matches 429 only", () => {
    expect(isRateLimitStatus(429)).toBe(true);
    expect(isRateLimitStatus(503)).toBe(false);
    expect(isRateLimitStatus(200)).toBe(false);
  });
});

describe("backoffDelay", () => {
  const config = resolveRetry({ baseDelayMs: 100, maxDelayMs: 1000 });

  it("uses exponential backoff when no Retry-After is given", () => {
    expect(backoffDelay(0, undefined, config)).toBe(100);
    expect(backoffDelay(1, undefined, config)).toBe(200);
    expect(backoffDelay(2, undefined, config)).toBe(400);
  });

  it("caps every wait at maxDelay", () => {
    expect(backoffDelay(10, undefined, config)).toBe(1000);
    expect(backoffDelay(0, 999_999, config)).toBe(1000);
  });

  it("honours Retry-After when present", () => {
    expect(backoffDelay(3, 250, config)).toBe(250);
  });
});

describe("defaultWait", () => {
  it("resolves after the delay", async () => {
    await expect(defaultWait(1)).resolves.toBeUndefined();
  });

  it("rejects when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(defaultWait(1000, controller.signal)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("rejects when aborted mid-wait", async () => {
    const controller = new AbortController();
    const pending = defaultWait(1000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});
