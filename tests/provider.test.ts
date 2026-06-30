import { describe, expect, it } from "vitest";
import {
  costRank,
  defineModel,
  defineProvider,
  isProviderShape,
  latencyOf,
  modelId,
  ProviderRegistry,
  providerId,
  qualityOf,
  weightOf,
} from "../src/provider/index.js";
import { flash, gpt, localModel, models, providers, sonnet } from "./helpers.js";

describe("isProviderShape", () => {
  it("recognizes the four supported shapes and rejects others", () => {
    expect(isProviderShape("openai")).toBe(true);
    expect(isProviderShape("anthropic")).toBe(true);
    expect(isProviderShape("gemini")).toBe(true);
    expect(isProviderShape("openai-compatible")).toBe(true);
    expect(isProviderShape("cohere")).toBe(false);
    expect(isProviderShape(42)).toBe(false);
  });
});

describe("id minters", () => {
  it("reject empty ids", () => {
    expect(() => providerId("")).toThrowError(/provider id/);
    expect(() => modelId("")).toThrowError(/model id/);
  });
});

describe("defineProvider", () => {
  it("freezes a validated descriptor with optional fields", () => {
    const provider = defineProvider({ id: "x", shape: "openai", baseUrl: "u", label: "L" });
    expect(provider.baseUrl).toBe("u");
    expect(provider.label).toBe("L");
    expect(Object.isFrozen(provider)).toBe(true);
  });

  it("rejects an unknown shape", () => {
    expect(() => defineProvider({ id: "x", shape: "bogus" as "openai" })).toThrowError(/shape/);
  });
});

describe("defineModel", () => {
  it("validates the cost profile", () => {
    expect(() =>
      defineModel({ id: "m", provider: "p", model: "v", cost: { inputPerMTok: -1, outputPerMTok: 1 } }),
    ).toThrowError(/inputPerMTok/);
    expect(() =>
      defineModel({ id: "m", provider: "p", model: "v", cost: { inputPerMTok: 1, outputPerMTok: -1 } }),
    ).toThrowError(/outputPerMTok/);
    expect(() =>
      defineModel({
        id: "m",
        provider: "p",
        model: "v",
        cost: { inputPerMTok: 1, outputPerMTok: 1, cachedPerMTok: -1 },
      }),
    ).toThrowError(/cachedPerMTok/);
  });

  it("validates quality, weight, latencyHint, and contextWindow", () => {
    const base = { id: "m", provider: "p", model: "v", cost: { inputPerMTok: 1, outputPerMTok: 1 } };
    expect(() => defineModel({ ...base, quality: 0 })).toThrowError(/quality/);
    expect(() => defineModel({ ...base, quality: 1.1 })).toThrowError(/quality/);
    expect(() => defineModel({ ...base, weight: -1 })).toThrowError(/weight/);
    expect(() => defineModel({ ...base, latencyHint: -1 })).toThrowError(/latencyHint/);
    expect(() => defineModel({ ...base, contextWindow: 0 })).toThrowError(/contextWindow/);
  });

  it("rejects an empty model name", () => {
    expect(() =>
      defineModel({ id: "m", provider: "p", model: "", cost: { inputPerMTok: 1, outputPerMTok: 1 } }),
    ).toThrowError(/model name/);
  });
});

describe("ordering accessors", () => {
  it("default quality to 0.5 and weight to quality", () => {
    const bare = defineModel({
      id: "b",
      provider: "p",
      model: "v",
      cost: { inputPerMTok: 1, outputPerMTok: 1 },
    });
    expect(qualityOf(bare)).toBe(0.5);
    expect(weightOf(bare)).toBe(0.5);
    expect(weightOf(gpt)).toBe(qualityOf(gpt));
    expect(weightOf(localModel)).toBe(0.2);
  });

  it("computes cost rank and latency", () => {
    expect(costRank(gpt)).toBe(20);
    expect(costRank(flash)).toBeCloseTo(1.5, 6);
    expect(latencyOf(sonnet)).toBe(600);
    const noLatency = defineModel({
      id: "n",
      provider: "p",
      model: "v",
      cost: { inputPerMTok: 1, outputPerMTok: 1 },
    });
    expect(latencyOf(noLatency)).toBe(0);
  });
});

describe("ProviderRegistry", () => {
  it("registers providers and models and resolves shapes", () => {
    const registry = new ProviderRegistry(providers, models);
    expect(registry.size).toBe(4);
    expect(registry.hasModel(gpt.id)).toBe(true);
    expect(registry.shapeOf(sonnet)).toBe("anthropic");
    expect(registry.providerOf(flash).shape).toBe("gemini");
    expect(registry.providers()).toHaveLength(4);
    expect(registry.models()).toHaveLength(4);
  });

  it("rejects a model whose provider is not registered", () => {
    const registry = new ProviderRegistry();
    expect(() => registry.registerModel(gpt)).toThrowError(/unregistered provider/);
  });

  it("throws on unknown lookups", () => {
    const registry = new ProviderRegistry(providers, models);
    expect(() => registry.provider(providerId("nope"))).toThrowError(/no provider/);
    expect(() => registry.model(modelId("nope"))).toThrowError(/no model/);
  });
});
