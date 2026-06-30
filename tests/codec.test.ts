import { describe, expect, it } from "vitest";
import {
  collectStream,
  createEchoDispatch,
  decodeResponse,
  decodeStream,
  encodeRequest,
  encodeResponse,
  streamChunksOf,
} from "../src/codec/index.js";
import type {
  ChatRequest,
  ChatResponse,
  ModelDescriptor,
  ProviderCall,
  ProviderShape,
} from "../src/types.js";
import { anthropicProvider, flash, gpt, openaiProvider, sonnet } from "./helpers.js";

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

const textResponse: ChatResponse = {
  text: "hello world",
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 12, outputTokens: 6, cachedTokens: 2 },
};

const toolResponse: ChatResponse = {
  text: "calling a tool",
  toolCalls: [{ id: "call_1", name: "search", arguments: '{"q":"caduceus"}' }],
  finishReason: "tool-calls",
  usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
};

const shapes: ProviderShape[] = ["openai", "anthropic", "gemini", "openai-compatible"];

describe("response round-trip", () => {
  for (const shape of shapes) {
    it(`round-trips text through ${shape}`, () => {
      const body = encodeResponse(shape, textResponse, gpt);
      const decoded = decodeResponse(shape, body);
      expect(decoded.text).toBe("hello world");
      expect(decoded.finishReason).toBe("stop");
      expect(decoded.usage).toEqual(textResponse.usage);
    });
  }

  it("round-trips tool calls through openai", () => {
    const decoded = decodeResponse("openai", encodeResponse("openai", toolResponse, gpt));
    expect(decoded.finishReason).toBe("tool-calls");
    expect(decoded.toolCalls).toEqual(toolResponse.toolCalls);
  });

  it("round-trips tool calls through anthropic", () => {
    const decoded = decodeResponse("anthropic", encodeResponse("anthropic", toolResponse, sonnet));
    expect(decoded.finishReason).toBe("tool-calls");
    expect(decoded.toolCalls[0]?.name).toBe("search");
    expect(JSON.parse(decoded.toolCalls[0]?.arguments ?? "{}")).toEqual({ q: "caduceus" });
  });

  it("round-trips tool calls through gemini and infers the finish reason", () => {
    const decoded = decodeResponse("gemini", encodeResponse("gemini", toolResponse, flash));
    expect(decoded.finishReason).toBe("tool-calls");
    expect(decoded.toolCalls[0]?.name).toBe("search");
    expect(JSON.parse(decoded.toolCalls[0]?.arguments ?? "{}")).toEqual({ q: "caduceus" });
  });
});

describe("encodeRequest", () => {
  const request: ChatRequest = {
    messages: [
      { role: "system", content: "Be terse." },
      { role: "user", content: "Find docs." },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "search", arguments: '{"q":"x"}' }] },
      { role: "tool", content: '{"hits":1}', toolCallId: "c1", name: "search" },
    ],
    tools: [{ name: "search", description: "search the web", parameters: { type: "object" } }],
    toolChoice: "auto",
    maxOutputTokens: 256,
    temperature: 0.2,
    stop: ["END"],
  };

  it("encodes the openai shape with tools and a tool message", () => {
    const body = encodeRequest("openai", request, gpt) as Record<string, unknown>;
    expect(body["model"]).toBe("gpt-5");
    expect(Array.isArray(body["messages"])).toBe(true);
    expect(Array.isArray(body["tools"])).toBe(true);
    expect(body["tool_choice"]).toBe("auto");
    expect(body["max_tokens"]).toBe(256);
    expect(body["stop"]).toEqual(["END"]);
  });

  it("encodes the anthropic shape with system separated and a default max_tokens path", () => {
    const body = encodeRequest("anthropic", request, sonnet) as Record<string, unknown>;
    expect(body["system"]).toBe("Be terse.");
    expect(body["max_tokens"]).toBe(256);
    expect(Array.isArray(body["messages"])).toBe(true);
    const fresh = encodeRequest(
      "anthropic",
      { messages: [{ role: "user", content: "hi" }] },
      sonnet,
    ) as Record<string, unknown>;
    expect(fresh["max_tokens"]).toBe(1024);
  });

  it("encodes the gemini shape with systemInstruction and generationConfig, no model in body", () => {
    const body = encodeRequest("gemini", request, flash) as Record<string, unknown>;
    expect(body["model"]).toBeUndefined();
    expect(body["systemInstruction"]).toBeDefined();
    expect(body["generationConfig"]).toMatchObject({ maxOutputTokens: 256, temperature: 0.2 });
    expect(Array.isArray(body["contents"])).toBe(true);
  });

  it("maps tool choices per shape", () => {
    const required = {
      messages: [{ role: "user", content: "x" }],
      tools: [{ name: "t" }],
      toolChoice: "required",
    } as const;
    expect((encodeRequest("openai", required, gpt) as Record<string, unknown>)["tool_choice"]).toBe(
      "required",
    );
    expect((encodeRequest("anthropic", required, sonnet) as Record<string, unknown>)["tool_choice"]).toEqual({
      type: "any",
    });
    const gem = encodeRequest("gemini", required, flash) as Record<string, unknown>;
    expect(gem["toolConfig"]).toEqual({ functionCallingConfig: { mode: "ANY" } });
    const named = {
      messages: [{ role: "user", content: "x" }],
      tools: [{ name: "t" }],
      toolChoice: { name: "t" },
    } as const;
    expect((encodeRequest("openai", named, gpt) as Record<string, unknown>)["tool_choice"]).toEqual({
      type: "function",
      function: { name: "t" },
    });
  });

  it("rejects an unknown shape", () => {
    expect(() => encodeRequest("bogus" as ProviderShape, request, gpt)).toThrowError(
      /unknown provider shape/,
    );
  });
});

describe("decodeResponse errors and defaults", () => {
  it("defaults usage when missing", () => {
    const decoded = decodeResponse("openai", {
      choices: [{ message: { content: "x" }, finish_reason: "stop" }],
    });
    expect(decoded.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  });

  it("throws on a malformed body", () => {
    expect(() => decodeResponse("openai", { choices: [] })).toThrowError(/no choices/);
    expect(() => decodeResponse("anthropic", { content: "no" })).toThrowError(/content must be an array/);
    expect(() => decodeResponse("gemini", { candidates: [] })).toThrowError(/no candidates/);
    expect(() => decodeResponse("openai", 7)).toThrowError(/must be an object/);
  });
});

describe("streaming", () => {
  for (const shape of shapes) {
    it(`normalizes a ${shape} stream and collects it back`, async () => {
      const chunks = fromArray(streamChunksOf(shape, textResponse));
      const events = decodeStream(shape, chunks);
      const collected = await collectStream(events);
      expect(collected.text).toBe("hello world");
      expect(collected.finishReason).toBe("stop");
    });
  }

  it("emits a start event first", async () => {
    const first: unknown[] = [];
    for await (const event of decodeStream("openai", fromArray([]))) {
      first.push(event);
    }
    expect(first[0]).toEqual({ type: "start" });
  });

  it("collects streamed tool-call deltas", async () => {
    const firstArgs = '{"q":';
    const secondArgs = '"x"}';
    const chunks: unknown[] = [
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "c1", function: { name: "search", arguments: firstArgs } }],
            },
          },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: secondArgs } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const collected = await collectStream(decodeStream("openai", fromArray(chunks)));
    expect(collected.toolCalls[0]).toEqual({ id: "c1", name: "search", arguments: '{"q":"x"}' });
    expect(collected.finishReason).toBe("tool-calls");
  });

  it("rejects an unknown shape while streaming", async () => {
    await expect(collectStream(decodeStream("bogus" as ProviderShape, fromArray([])))).rejects.toMatchObject({
      code: "INVALID_SHAPE",
    });
  });
});

function callFor(shape: ProviderShape, model: ModelDescriptor, stream: boolean): ProviderCall {
  const request: ChatRequest = { messages: [{ role: "user", content: "ping the echo" }] };
  const provider = shape === "anthropic" ? anthropicProvider : openaiProvider;
  return { provider, model, shape, stream, body: encodeRequest(shape, request, model), request };
}

describe("createEchoDispatch", () => {
  it("returns a shape-correct json response that decodes back", async () => {
    const result = await createEchoDispatch()(callFor("openai", gpt, false));
    expect(result.kind).toBe("json");
    if (result.kind === "json") {
      expect(decodeResponse("openai", result.body).text).toContain("caduceus echo via gpt");
    }
  });

  it("streams a shape-correct response", async () => {
    const result = await createEchoDispatch()(callFor("anthropic", sonnet, true));
    expect(result.kind).toBe("stream");
    if (result.kind === "stream") {
      const collected = await collectStream(decodeStream("anthropic", result.chunks));
      expect(collected.text).toContain("ping the echo");
    }
  });

  it("honours a custom answer and a forced failure", async () => {
    const custom = await createEchoDispatch({ answer: () => "fixed" })(callFor("openai", gpt, false));
    if (custom.kind === "json") {
      expect(decodeResponse("openai", custom.body).text).toBe("fixed");
    }
    await expect(
      createEchoDispatch({ failOn: ({ model }) => model.id === "gpt" })(callFor("openai", gpt, false)),
    ).rejects.toMatchObject({
      code: "DISPATCH_FAILED",
    });
  });
});

describe("provider-specific streaming and tool encoding", () => {
  it("normalizes an anthropic tool stream", async () => {
    const chunks: unknown[] = [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "tu1", name: "lookup" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"id":1}' },
      },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0 },
      },
    ];
    const collected = await collectStream(decodeStream("anthropic", fromArray(chunks)));
    expect(collected.text).toBe("done");
    expect(collected.toolCalls[0]).toMatchObject({ id: "tu1", name: "lookup", arguments: '{"id":1}' });
    expect(collected.finishReason).toBe("tool-calls");
    expect(collected.usage.inputTokens).toBe(3);
  });

  it("normalizes a gemini tool stream", async () => {
    const chunks: unknown[] = [
      { candidates: [{ content: { parts: [{ text: "hi" }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: "lookup", args: { id: 2 } } }] } }] },
      {
        candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
      },
    ];
    const collected = await collectStream(decodeStream("gemini", fromArray(chunks)));
    expect(collected.text).toBe("hi");
    expect(collected.toolCalls[0]?.name).toBe("lookup");
    expect(collected.usage.outputTokens).toBe(2);
  });

  it("encodes assistant tool calls and tool results for anthropic and gemini", () => {
    const request: ChatRequest = {
      messages: [
        {
          role: "assistant",
          content: "thinking",
          toolCalls: [{ id: "c1", name: "lookup", arguments: '{"id":1}' }],
        },
        { role: "tool", content: '{"ok":true}', toolCallId: "c1", name: "lookup" },
      ],
    };
    const anthropic = JSON.stringify(encodeRequest("anthropic", request, sonnet));
    expect(anthropic).toContain("tool_use");
    expect(anthropic).toContain("tool_result");
    const gemini = JSON.stringify(encodeRequest("gemini", request, flash));
    expect(gemini).toContain("functionCall");
    expect(gemini).toContain("functionResponse");
  });
});
