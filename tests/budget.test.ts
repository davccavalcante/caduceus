import { describe, expect, it } from "vitest";
import {
  BudgetTracker,
  costOf,
  estimateRequestTokens,
  estimateTokens,
  forecastUsd,
  ZERO_COST,
} from "../src/budget/index.js";
import { gpt, sampleRequest } from "./helpers.js";

describe("estimateTokens", () => {
  it("estimates input from length and assumes an output size", () => {
    const estimate = estimateTokens("x".repeat(40), { expectedOutputTokens: 7 });
    expect(estimate.inputTokens).toBe(10);
    expect(estimate.outputTokens).toBe(7);
    expect(estimate.cachedTokens).toBe(0);
  });

  it("rejects a non-positive charsPerToken", () => {
    expect(() => estimateTokens("x", { charsPerToken: 0 })).toThrowError(/charsPerToken/);
  });

  it("rejects a negative expectedOutputTokens", () => {
    expect(() => estimateTokens("x", { expectedOutputTokens: -1 })).toThrowError(/expectedOutputTokens/);
  });
});

describe("estimateRequestTokens", () => {
  it("sums message content and honours maxOutputTokens", () => {
    const estimate = estimateRequestTokens({ ...sampleRequest, maxOutputTokens: 32 });
    expect(estimate.outputTokens).toBe(32);
    expect(estimate.inputTokens).toBeGreaterThan(0);
  });

  it("includes tool definitions in the input estimate", () => {
    const withTools = estimateRequestTokens({
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "search", description: "find things", parameters: { type: "object" } }],
    });
    const withoutTools = estimateRequestTokens({ messages: [{ role: "user", content: "hi" }] });
    expect(withTools.inputTokens).toBeGreaterThan(withoutTools.inputTokens);
  });
});

describe("costOf", () => {
  it("prices a token split against a profile", () => {
    const cost = costOf({ inputTokens: 1_000_000, outputTokens: 1_000_000, cachedTokens: 0 }, gpt.cost);
    expect(cost).toBeCloseTo(20, 6);
  });

  it("defaults the cached rate to the input rate", () => {
    const cost = costOf(
      { inputTokens: 0, outputTokens: 0, cachedTokens: 1_000_000 },
      {
        inputPerMTok: 4,
        outputPerMTok: 8,
      },
    );
    expect(cost).toBeCloseTo(4, 6);
  });

  it("prices zero against the zero profile", () => {
    expect(costOf({ inputTokens: 9, outputTokens: 9, cachedTokens: 9 }, ZERO_COST)).toBe(0);
  });
});

describe("forecastUsd", () => {
  it("forecasts a request against a model", () => {
    expect(forecastUsd(sampleRequest, gpt)).toBeGreaterThan(0);
  });
});

describe("BudgetTracker", () => {
  it("tracks spend and remaining under a ceiling", () => {
    const tracker = new BudgetTracker(1);
    expect(tracker.remainingUsd()).toBe(1);
    tracker.charge(0.4);
    expect(tracker.spentUsd).toBeCloseTo(0.4, 6);
    expect(tracker.remainingUsd()).toBeCloseTo(0.6, 6);
  });

  it("allows anything without a ceiling", () => {
    const tracker = new BudgetTracker();
    expect(tracker.canAfford(1_000_000)).toBe(true);
    expect(tracker.remainingUsd()).toBeUndefined();
  });

  it("throws BUDGET_EXCEEDED when a charge would breach the ceiling", () => {
    const tracker = new BudgetTracker(0.5);
    tracker.charge(0.5);
    expect(tracker.canAfford(0.01)).toBe(false);
    let code = "";
    try {
      tracker.assertCanAfford(0.01);
    } catch (error) {
      code = (error as { code: string }).code;
    }
    expect(code).toBe("BUDGET_EXCEEDED");
  });

  it("rejects an invalid ceiling", () => {
    expect(() => new BudgetTracker(-1)).toThrowError(/ceiling/);
  });

  it("rejects a negative charge", () => {
    expect(() => new BudgetTracker().charge(-1)).toThrowError(/non-negative/);
  });

  it("resets spend but keeps the ceiling", () => {
    const tracker = new BudgetTracker(2);
    tracker.charge(1);
    tracker.reset();
    expect(tracker.spentUsd).toBe(0);
    expect(tracker.ceilingUsd).toBe(2);
  });
});
