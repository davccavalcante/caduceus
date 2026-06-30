import { describe, expect, it } from "vitest";
import { collectStream, createEchoDispatch, encodeResponse, streamChunksOf } from "../src/codec/index.js";
import { Caduceus } from "../src/transport/index.js";
import type { ChatResponse, Dispatch } from "../src/types.js";
import {
  fakeClock,
  gpt,
  models,
  openaiProvider,
  providers,
  recordingDispatch,
  sampleRequest,
} from "./helpers.js";

function newCaduceus(
  dispatch: Dispatch,
  extra: Partial<{ strategy: "cost-first" | "quality-first" | "round-robin" }> = {},
) {
  return new Caduceus({ dispatch, providers, models, clock: fakeClock(), ...extra });
}

describe("plan", () => {
  it("orders candidates and forecasts the first attempt", () => {
    const { dispatch } = recordingDispatch();
    const plan = newCaduceus(dispatch).plan(sampleRequest);
    expect(plan.strategy).toBe("cost-then-quality");
    expect(plan.candidates.map((candidate) => candidate.model)).toEqual(["local", "flash", "sonnet", "gpt"]);
    expect(plan.estimatedCostUsd).toBe(plan.candidates[0]?.estimatedCostUsd);
  });

  it("honours a strategy override", () => {
    const { dispatch } = recordingDispatch();
    const plan = newCaduceus(dispatch).plan(sampleRequest, { strategy: "quality-first" });
    expect(plan.candidates[0]?.model).toBe("gpt");
    expect(plan.estimatedCostUsd).toBeGreaterThan(0);
  });
});

describe("complete", () => {
  it("routes to the first candidate and records the attempt", async () => {
    const { dispatch, calls } = recordingDispatch();
    const result = await newCaduceus(dispatch).complete(sampleRequest, { strategy: "quality-first" });
    expect(result.winner.model).toBe("gpt");
    expect(result.response.text).toBe("answer from gpt");
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.outcome).toBe("success");
    expect(result.totalCostUsd).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
  });

  it("fails over to the next candidate when a model fails", async () => {
    const { dispatch } = recordingDispatch({ failIds: ["local", "flash"] });
    const result = await newCaduceus(dispatch).complete(sampleRequest, { strategy: "cost-first" });
    expect(result.attempts.map((attempt) => `${attempt.model}:${attempt.outcome}`)).toEqual([
      "local:failure",
      "flash:failure",
      "sonnet:success",
    ]);
    expect(result.winner.model).toBe("sonnet");
  });

  it("treats an HTTP error status as a failure and fails over", async () => {
    const { dispatch } = recordingDispatch({ errorStatusIds: ["local"] });
    const result = await newCaduceus(dispatch).complete(sampleRequest, { strategy: "cost-first" });
    expect(result.attempts[0]?.outcome).toBe("failure");
    expect(result.attempts[0]?.error).toMatch(/status 503/);
    expect(result.winner.model).toBe("flash");
  });

  it("skips a model whose breaker is open", async () => {
    const { dispatch } = recordingDispatch({ failIds: ["local"] });
    const transport = new Caduceus({
      dispatch,
      providers,
      models,
      clock: fakeClock(),
      breaker: { failureThreshold: 1, cooldownMs: 100_000 },
      strategy: "cost-first",
    });
    await transport.complete(sampleRequest);
    const second = await transport.complete(sampleRequest);
    expect(second.attempts[0]).toMatchObject({
      model: "local",
      outcome: "skipped-open",
      breakerState: "open",
    });
    expect(second.winner.model).toBe("flash");
  });

  it("throws BUDGET_EXCEEDED when every candidate is unaffordable", async () => {
    const { dispatch } = recordingDispatch();
    await expect(
      newCaduceus(dispatch).complete(sampleRequest, { models: [gpt.id], budgetUsd: 0 }),
    ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("throws NO_ROUTE when every candidate fails", async () => {
    const { dispatch } = recordingDispatch({ failIds: ["gpt", "sonnet", "flash", "local"] });
    await expect(newCaduceus(dispatch).complete(sampleRequest)).rejects.toMatchObject({ code: "NO_ROUTE" });
  });

  it("throws NO_ROUTE when no models are registered", async () => {
    const { dispatch } = recordingDispatch();
    await expect(new Caduceus({ dispatch }).complete(sampleRequest)).rejects.toMatchObject({
      code: "NO_ROUTE",
    });
  });

  it("rejects an empty models override", async () => {
    const { dispatch } = recordingDispatch();
    await expect(newCaduceus(dispatch).complete(sampleRequest, { models: [] })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
  });

  it("rejects a request with no messages", async () => {
    const { dispatch } = recordingDispatch();
    await expect(newCaduceus(dispatch).complete({ messages: [] })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
  });

  it("measures latency from the injected clock", async () => {
    const clock = fakeClock(1000);
    const { dispatch } = recordingDispatch({ clock, latency: 5 });
    const transport = new Caduceus({ dispatch, providers, models, clock, strategy: "quality-first" });
    const result = await transport.complete(sampleRequest, { models: [gpt.id] });
    expect(result.attempts[0]?.latencyMs).toBe(5);
  });

  it("collects a stream when a dispatch returns one for a non-streaming route", async () => {
    const wrapped: Dispatch = (call) => {
      const chunks = streamChunksOf(call.shape, {
        text: "streamed answer",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      });
      async function* iter(): AsyncIterable<unknown> {
        for (const chunk of chunks) {
          yield chunk;
        }
      }
      return Promise.resolve({ kind: "stream", status: 200, chunks: iter() });
    };
    const result = await newCaduceus(wrapped).complete(sampleRequest, { strategy: "quality-first" });
    expect(result.response.text).toBe("streamed answer");
  });
});

describe("round-robin", () => {
  it("rotates the winner across successive requests", async () => {
    const { dispatch } = recordingDispatch();
    const transport = newCaduceus(dispatch, { strategy: "round-robin" });
    const a = await transport.complete(sampleRequest);
    const b = await transport.complete(sampleRequest);
    const c = await transport.complete(sampleRequest);
    expect([a.winner.model, b.winner.model, c.winner.model]).toEqual(["gpt", "sonnet", "flash"]);
  });
});

describe("breaker snapshot", () => {
  it("reports and resets breaker state", async () => {
    const { dispatch } = recordingDispatch({ failIds: ["local"] });
    const transport = new Caduceus({
      dispatch,
      providers,
      models,
      clock: fakeClock(),
      breaker: { failureThreshold: 1, cooldownMs: 100_000 },
      strategy: "cost-first",
    });
    await transport.complete(sampleRequest);
    expect(transport.breakerSnapshot()["local"]?.state).toBe("open");
    transport.resetBreakers();
    expect(transport.breakerSnapshot()["local"]?.state).toBe("closed");
  });
});

describe("stream", () => {
  it("streams from the first model that connects, after failover", async () => {
    const dispatch = createEchoDispatch({ failOn: ({ model }) => model.id === "local" });
    const transport = new Caduceus({
      dispatch,
      providers,
      models,
      clock: fakeClock(),
      strategy: "cost-first",
    });
    const route = await transport.stream(sampleRequest);
    expect(route.winner.model).toBe("flash");
    expect(route.attempts[0]).toMatchObject({ model: "local", outcome: "failure" });
    const collected = await collectStream(route.stream);
    expect(collected.text).toContain("caduceus echo via flash");
  });

  it("throws NO_ROUTE when no model can stream", async () => {
    const dispatch = createEchoDispatch({ failOn: () => true });
    const transport = new Caduceus({ dispatch, providers, models, clock: fakeClock() });
    await expect(transport.stream(sampleRequest)).rejects.toMatchObject({ code: "NO_ROUTE" });
  });
});

describe("rate-limit recovery", () => {
  function rateLimitDispatch(targetId: string, failTimes: number, retryAfterMs?: number): Dispatch {
    let failed = 0;
    return (call) => {
      if (call.model.id === targetId && failed < failTimes) {
        failed += 1;
        return Promise.resolve({
          kind: "json",
          status: 429,
          body: {},
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      const response: ChatResponse = {
        text: `ok ${call.model.id}`,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
      };
      return Promise.resolve({
        kind: "json",
        status: 200,
        body: encodeResponse(call.shape, response, call.model),
      });
    };
  }

  it("retries a rate-limited model honoring Retry-After, then succeeds", async () => {
    const clock = fakeClock(1000);
    const waits: number[] = [];
    const wait = (ms: number) => {
      waits.push(ms);
      clock.advance(ms);
      return Promise.resolve();
    };
    const transport = new Caduceus({
      dispatch: rateLimitDispatch("gpt", 2, 50),
      providers,
      models,
      clock,
      wait,
      strategy: "quality-first",
    });
    const result = await transport.complete(sampleRequest, { models: [gpt.id] });
    expect(result.winner.model).toBe("gpt");
    expect(result.attempts[0]).toMatchObject({ outcome: "success", retries: 2, waitedMs: 100 });
    expect(waits).toEqual([50, 50]);
    expect(transport.breakerSnapshot()["gpt"]?.state).toBe("closed");
  });

  it("fails over after exhausting retries on a sustained 429", async () => {
    const clock = fakeClock(1000);
    const wait = (ms: number) => {
      clock.advance(ms);
      return Promise.resolve();
    };
    const transport = new Caduceus({
      dispatch: rateLimitDispatch("local", 10),
      providers,
      models,
      clock,
      wait,
      strategy: "cost-first",
    });
    const result = await transport.complete(sampleRequest);
    expect(result.attempts[0]).toMatchObject({ model: "local", outcome: "failure" });
    expect(result.attempts[0]?.error).toMatch(/rate limited/);
    expect(result.winner.model).toBe("flash");
  });

  it("respects a per-request maxRetries of 0 with immediate failover", async () => {
    const waits: number[] = [];
    const wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    const transport = new Caduceus({
      dispatch: rateLimitDispatch("local", 10),
      providers,
      models,
      clock: fakeClock(1000),
      wait,
      strategy: "cost-first",
    });
    const result = await transport.complete(sampleRequest, { retry: { maxRetries: 0 } });
    expect(waits).toEqual([]);
    expect(result.attempts[0]).toMatchObject({ model: "local", outcome: "failure" });
    expect(result.winner.model).toBe("flash");
  });
});

describe("registration", () => {
  it("registers providers and models after construction", () => {
    const { dispatch } = recordingDispatch();
    const transport = new Caduceus({ dispatch });
    transport.registerProvider(openaiProvider).registerModel(gpt);
    expect(transport.models().map((model) => model.id)).toContain("gpt");
    expect(transport.providers()).toHaveLength(1);
  });
});
