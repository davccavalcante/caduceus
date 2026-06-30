import { describe, expect, it } from "vitest";
import {
  agentClientFromCaduceus,
  createTransportTool,
  describeRouteTool,
  dispatchFromOpenAIChat,
  dispatchFromVercel,
  parseRouteToolInput,
  ROUTE_TOOL_NAME,
  respondWith,
  streamWith,
  toJsonSafe,
  withKeyRotation,
} from "../src/adapter/index.js";
import {
  collectStream,
  createEchoDispatch,
  decodeResponse,
  decodeStream,
  encodeRequest,
  encodeResponse,
} from "../src/codec/index.js";
import { Caduceus } from "../src/transport/index.js";
import type { ChatRequest, ChatResponse, Dispatch, ProviderCall, ProviderShape } from "../src/types.js";
import { anthropicProvider, fakeClock, gpt, models, openaiProvider, providers, sonnet } from "./helpers.js";

function callFor(shape: ProviderShape, stream = false): ProviderCall {
  const provider = shape === "anthropic" ? anthropicProvider : openaiProvider;
  const model = shape === "anthropic" ? sonnet : gpt;
  const request: ChatRequest = { messages: [{ role: "user", content: "hi" }] };
  return { provider, model, shape, stream, body: encodeRequest(shape, request, model), request };
}

const sampleResponse: ChatResponse = {
  text: "wrapped",
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 4, outputTokens: 2, cachedTokens: 0 },
};

describe("respondWith and streamWith", () => {
  it("wrap a normalized response per shape", async () => {
    const json = respondWith(callFor("openai"), sampleResponse);
    expect(json.kind).toBe("json");
    if (json.kind === "json") {
      expect(decodeResponse("openai", json.body).text).toBe("wrapped");
    }
    const stream = streamWith(callFor("anthropic", true), sampleResponse);
    expect(stream.kind).toBe("stream");
    if (stream.kind === "stream") {
      expect((await collectStream(decodeStream("anthropic", stream.chunks))).text).toBe("wrapped");
    }
  });
});

describe("dispatchFromVercel", () => {
  it("bridges a generate function and maps usage", async () => {
    const dispatch = dispatchFromVercel(async (input) => ({
      text: `vercel ${input.model}`,
      usage: { promptTokens: 7, completionTokens: 3 },
      finishReason: "stop",
    }));
    const result = await dispatch(callFor("openai"));
    if (result.kind === "json") {
      const decoded = decodeResponse("openai", result.body);
      expect(decoded.text).toBe("vercel gpt-5");
      expect(decoded.usage.inputTokens).toBe(7);
      expect(decoded.usage.outputTokens).toBe(3);
    }
  });

  it("maps tool calls and infers the finish reason", async () => {
    const dispatch = dispatchFromVercel(async () => ({
      content: "",
      toolCalls: [{ toolName: "search", args: { q: "x" } }],
    }));
    const result = await dispatch(callFor("openai"));
    if (result.kind === "json") {
      const decoded = decodeResponse("openai", result.body);
      expect(decoded.finishReason).toBe("tool-calls");
      expect(decoded.toolCalls[0]?.name).toBe("search");
    }
  });

  it("supports streaming", async () => {
    const dispatch = dispatchFromVercel(async () => ({ text: "streamy" }));
    const result = await dispatch(callFor("openai", true));
    expect(result.kind).toBe("stream");
  });
});

describe("dispatchFromOpenAIChat", () => {
  it("forwards the encoded body and wraps the response", async () => {
    const dispatch = dispatchFromOpenAIChat((body) => {
      expect(body).toBeTypeOf("object");
      return Promise.resolve(encodeResponse("openai", sampleResponse, gpt));
    });
    const result = await dispatch(callFor("openai"));
    if (result.kind === "json") {
      expect(decodeResponse("openai", result.body).text).toBe("wrapped");
    }
  });

  it("rejects a non-openai shape", async () => {
    const dispatch = dispatchFromOpenAIChat(() => Promise.resolve({}));
    await expect(dispatch(callFor("anthropic"))).rejects.toMatchObject({ code: "INVALID_SHAPE" });
  });
});

describe("agentClientFromCaduceus", () => {
  it("implements the AgentClient contract over the transport", async () => {
    const transport = new Caduceus({ dispatch: createEchoDispatch(), providers, models, clock: fakeClock() });
    const client = agentClientFromCaduceus(transport, { modelsFor: () => [gpt.id], budgetUsd: 1 });
    const result = await client.invoke({
      role: "worker",
      task: "Summarize the trace.",
      system: "Be terse.",
      agent: { id: "a1" },
      priorContributions: [{ content: "prior context" }],
    });
    expect(result.content).toContain("caduceus echo via gpt");
    expect(result.inputTokens).toBeGreaterThan(0);
  });
});

describe("routing tool", () => {
  it("describes a schema and routes via the handler", async () => {
    const transport = new Caduceus({ dispatch: createEchoDispatch(), providers, models, clock: fakeClock() });
    const tool = createTransportTool(transport);
    expect(tool.name).toBe(ROUTE_TOOL_NAME);
    expect((describeRouteTool()["properties"] as Record<string, unknown>)["messages"]).toBeDefined();
    const output = (await tool.handler({
      messages: [{ role: "user", content: "route me" }],
      strategy: "quality-first",
    })) as Record<string, unknown>;
    expect(output["winner"]).toMatchObject({ model: "gpt" });
    expect(typeof output["text"]).toBe("string");
  });

  it("defensively validates tool input", () => {
    expect(() => parseRouteToolInput(7)).toThrowError(/must be an object/);
    expect(() => parseRouteToolInput({ messages: [] })).toThrowError(/non-empty array/);
    expect(() => parseRouteToolInput({ messages: [{ role: "boss", content: "x" }] })).toThrowError(
      /invalid role/,
    );
    expect(() => parseRouteToolInput({ messages: [{ role: "user", content: 1 }] })).toThrowError(
      /content must be a string/,
    );
    expect(() =>
      parseRouteToolInput({ messages: [{ role: "user", content: "x" }], strategy: "nope" }),
    ).toThrowError(/unknown strategy/);
    expect(() =>
      parseRouteToolInput({ messages: [{ role: "user", content: "x" }], budgetUsd: -1 }),
    ).toThrowError(/budgetUsd/);
    expect(() =>
      parseRouteToolInput({ messages: [{ role: "user", content: "x" }], models: [1] }),
    ).toThrowError(/array of strings/);
  });

  it("parses optional fields", () => {
    const { request, options } = parseRouteToolInput({
      messages: [{ role: "user", content: "x" }],
      strategy: "cost-first",
      budgetUsd: 2,
      models: ["gpt"],
    });
    expect(request.messages).toHaveLength(1);
    expect(options).toMatchObject({ strategy: "cost-first", budgetUsd: 2, models: ["gpt"] });
  });
});

describe("toJsonSafe", () => {
  it("drops functions and undefined members", () => {
    const safe = toJsonSafe({ a: 1, b: undefined, c: () => 1, d: { e: 2 } }) as Record<string, unknown>;
    expect(safe).toEqual({ a: 1, d: { e: 2 } });
  });
});

describe("withKeyRotation", () => {
  it("rotates through the key pool on each call", async () => {
    const used: string[] = [];
    const make =
      (key: string): Dispatch =>
      (c) => {
        used.push(key);
        return Promise.resolve(respondWith(c, sampleResponse));
      };
    const dispatch = withKeyRotation(make, ["k1", "k2"]);
    await dispatch(callFor("openai"));
    await dispatch(callFor("openai"));
    await dispatch(callFor("openai"));
    expect(used).toEqual(["k1", "k2", "k1"]);
  });

  it("rejects an empty key pool", () => {
    const make = (): Dispatch => (c) => Promise.resolve(respondWith(c, sampleResponse));
    expect(() => withKeyRotation(make, [])).toThrowError(/non-empty/);
  });
});
