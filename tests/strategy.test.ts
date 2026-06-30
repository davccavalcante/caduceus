import { describe, expect, it } from "vitest";
import { createStrategy, isStrategyKind, orderCandidates, STRATEGY_KINDS } from "../src/strategy/index.js";
import type { ModelDescriptor, StrategyKind } from "../src/types.js";
import { models } from "./helpers.js";

function ids(ordered: readonly ModelDescriptor[]): string[] {
  return ordered.map((model) => model.id as string);
}

describe("isStrategyKind", () => {
  it("recognizes the seven kinds", () => {
    expect(STRATEGY_KINDS).toHaveLength(7);
    for (const kind of STRATEGY_KINDS) {
      expect(isStrategyKind(kind)).toBe(true);
    }
    expect(isStrategyKind("nonsense")).toBe(false);
  });
});

describe("static strategies", () => {
  const cases: Array<[StrategyKind, string[]]> = [
    ["cost-then-quality", ["local", "flash", "sonnet", "gpt"]],
    ["cost-first", ["local", "flash", "sonnet", "gpt"]],
    ["quality-first", ["gpt", "sonnet", "flash", "local"]],
    ["latency-first", ["local", "flash", "sonnet", "gpt"]],
    ["weighted", ["gpt", "sonnet", "flash", "local"]],
    ["sequential-cascade", ["local", "flash", "sonnet", "gpt"]],
  ];

  for (const [kind, expected] of cases) {
    it(`orders by ${kind}`, () => {
      expect(ids(orderCandidates(kind, models))).toEqual(expected);
    });
  }
});

describe("round-robin", () => {
  it("rotates the starting model on each call", () => {
    const strategy = createStrategy("round-robin");
    expect(ids(strategy.order(models))).toEqual(["gpt", "sonnet", "flash", "local"]);
    expect(ids(strategy.order(models))).toEqual(["sonnet", "flash", "local", "gpt"]);
    expect(ids(strategy.order(models))).toEqual(["flash", "local", "gpt", "sonnet"]);
    expect(strategy.order([])).toEqual([]);
  });
});

describe("createStrategy", () => {
  it("throws on an unknown kind", () => {
    expect(() => createStrategy("bogus" as StrategyKind)).toThrowError(/unknown strategy/);
  });
});
