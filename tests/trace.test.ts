import { describe, expect, it } from "vitest";
import { modelId, providerId } from "../src/provider/index.js";
import {
  provenanceOf,
  renderTraceDot,
  renderTraceMermaid,
  sealTrace,
  sha256Hex,
  type TraceLike,
  traceJson,
  verifyTraceSeal,
} from "../src/trace/index.js";
import type { RouteAttempt } from "../src/types.js";

function buildAttempts(): RouteAttempt[] {
  return [
    {
      model: modelId("flash"),
      provider: providerId("google"),
      shape: "gemini",
      outcome: "failure",
      breakerState: "closed",
      error: 'rate limited "429"',
    },
    {
      model: modelId("gpt"),
      provider: providerId("openai"),
      shape: "openai",
      outcome: "success",
      breakerState: "closed",
      latencyMs: 12,
      costUsd: 0.0003,
    },
  ];
}

const trace: TraceLike = {
  request: "req_1",
  strategy: "cost-first",
  attempts: buildAttempts(),
  winner: { model: "gpt", provider: "openai" },
  totalCostUsd: 0.0003,
};

describe("provenanceOf", () => {
  it("returns the explicit winner", () => {
    expect(provenanceOf(trace)).toEqual({ model: "gpt", provider: "openai" });
  });

  it("falls back to the first successful attempt", () => {
    const noWinner: TraceLike = { request: "r", strategy: "cost-first", attempts: buildAttempts() };
    expect(provenanceOf(noWinner)).toEqual({ model: "gpt", provider: "openai" });
  });

  it("returns undefined when nothing succeeded", () => {
    const failed: TraceLike = {
      request: "r",
      strategy: "cost-first",
      attempts: [
        {
          model: modelId("flash"),
          provider: providerId("google"),
          shape: "gemini",
          outcome: "failure",
          breakerState: "closed",
        },
      ],
    };
    expect(provenanceOf(failed)).toBeUndefined();
  });
});

describe("traceJson", () => {
  it("includes attempts and optional winner and cost", () => {
    const view = traceJson(trace);
    expect((view["attempts"] as unknown[]).length).toBe(2);
    expect(view["winner"]).toEqual({ model: "gpt", provider: "openai" });
    expect(view["totalCostUsd"]).toBe(0.0003);
  });

  it("omits winner and cost when absent", () => {
    const view = traceJson({ request: "r", strategy: "cost-first", attempts: [] });
    expect(view["winner"]).toBeUndefined();
    expect(view["totalCostUsd"]).toBeUndefined();
  });
});

describe("renderTraceDot", () => {
  it("renders a digraph with escaped labels and the winner highlighted", () => {
    const dot = renderTraceDot(trace);
    expect(dot).toContain("digraph caduceus_route");
    expect(dot).toContain('"req" -> "a0"');
    expect(dot).toContain('"a0" -> "a1"');
    expect(dot).toContain("fillcolor");
    expect(dot).toContain('\\"429\\"');
    expect(dot).not.toContain('\n  "a0" [label="flash\ngoogle');
  });
});

describe("renderTraceMermaid", () => {
  it("renders a flowchart and styles the winner", () => {
    const mermaid = renderTraceMermaid(trace);
    expect(mermaid).toContain("flowchart LR");
    expect(mermaid).toContain("req --> a0");
    expect(mermaid).toContain("style a1 fill:#d6f5d6");
  });
});

describe("sealing", () => {
  it("computes a 64-character hex digest", async () => {
    const hash = await sha256Hex("caduceus");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("seals a trace and verifies the seal, detecting tampering", async () => {
    const seal = await sealTrace(trace);
    expect(await verifyTraceSeal(trace, seal)).toBe(true);
    const tampered: TraceLike = { ...trace, totalCostUsd: 9.99 };
    expect(await verifyTraceSeal(tampered, seal)).toBe(false);
  });
});
