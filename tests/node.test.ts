import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectStream,
  decodeResponse,
  decodeStream,
  encodeRequest,
  encodeResponse,
} from "../src/codec/index.js";
import {
  createFetchDispatch,
  loadModels,
  loadProviders,
  loadRequest,
  loadTrace,
  readJsonFile,
} from "../src/node/index.js";
import type {
  ChatRequest,
  ChatResponse,
  ModelDescriptor,
  ProviderCall,
  ProviderDescriptor,
} from "../src/types.js";
import {
  anthropicProvider,
  compatibleProvider,
  flash,
  geminiProvider,
  gpt,
  localModel,
  openaiProvider,
  sonnet,
} from "./helpers.js";

function call(provider: ProviderDescriptor, model: ModelDescriptor, stream = false): ProviderCall {
  const request: ChatRequest = { messages: [{ role: "user", content: "hi" }] };
  return {
    provider,
    model,
    shape: provider.shape,
    stream,
    body: encodeRequest(provider.shape, request, model),
    request,
    ...(provider.baseUrl !== undefined ? { url: provider.baseUrl } : {}),
  };
}

const okResponse: ChatResponse = {
  text: "from fetch",
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 0 },
};

function jsonFetch(
  captured: { url?: string; headers?: Record<string, string> },
  status = 200,
  shapeBody?: unknown,
): typeof fetch {
  return ((url: string, init: { headers: Record<string, string> }) => {
    captured.url = url;
    captured.headers = init.headers;
    return Promise.resolve({
      status,
      body: null,
      json: () => Promise.resolve(shapeBody ?? encodeResponse("openai", okResponse, gpt)),
    } as unknown as Response);
  }) as unknown as typeof fetch;
}

function streamBody(sse: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });
}

describe("createFetchDispatch", () => {
  it("posts to the chat-completions URL and decodes the json", async () => {
    const captured: { url?: string; headers?: Record<string, string> } = {};
    const dispatch = createFetchDispatch({
      fetch: jsonFetch(captured),
      auth: () => ({ authorization: "Bearer k" }),
    });
    const result = await dispatch(call(openaiProvider, gpt));
    expect(captured.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(captured.headers?.["authorization"]).toBe("Bearer k");
    if (result.kind === "json") {
      expect(decodeResponse("openai", result.body).text).toBe("from fetch");
    }
  });

  it("builds the right URL per shape", async () => {
    const captured: { url?: string } = {};
    const dispatch = createFetchDispatch({
      fetch: jsonFetch(captured, 200, encodeResponse("anthropic", okResponse, sonnet)),
    });
    await dispatch(call(anthropicProvider, sonnet));
    expect(captured.url).toBe("https://api.anthropic.com/v1/messages");
    await dispatch(call(geminiProvider, flash));
    expect(captured.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash:generateContent",
    );
    await dispatch(call(geminiProvider, flash, true));
    expect(captured.url).toContain(":streamGenerateContent?alt=sse");
    await dispatch(call(compatibleProvider, localModel));
    expect(captured.url).toBe("http://localhost:8080/v1/chat/completions");
  });

  it("returns the error status without throwing", async () => {
    const dispatch = createFetchDispatch({ fetch: jsonFetch({}, 503) });
    const result = await dispatch(call(openaiProvider, gpt));
    expect(result.status).toBe(503);
  });

  it("parses an SSE stream into normalized events", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"hello "}}]}\ndata: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\ndata: [DONE]\n';
    const fetchImpl = (() =>
      Promise.resolve({
        status: 200,
        body: streamBody(sse),
      } as unknown as Response)) as unknown as typeof fetch;
    const dispatch = createFetchDispatch({ fetch: fetchImpl });
    const result = await dispatch(call(openaiProvider, gpt, true));
    expect(result.kind).toBe("stream");
    if (result.kind === "stream") {
      const collected = await collectStream(decodeStream("openai", result.chunks));
      expect(collected.text).toBe("hello world");
      expect(collected.finishReason).toBe("stop");
    }
  });

  it("yields no frames for a streaming error status", async () => {
    const fetchImpl = (() =>
      Promise.resolve({ status: 500, body: null } as unknown as Response)) as unknown as typeof fetch;
    const dispatch = createFetchDispatch({ fetch: fetchImpl });
    const result = await dispatch(call(openaiProvider, gpt, true));
    expect(result.status).toBe(500);
    if (result.kind === "stream") {
      const seen: unknown[] = [];
      for await (const chunk of result.chunks) {
        seen.push(chunk);
      }
      expect(seen).toHaveLength(0);
    }
  });

  it("throws when a provider has no baseUrl", async () => {
    const dispatch = createFetchDispatch({ fetch: jsonFetch({}) });
    const noUrl: ProviderCall = { ...call(openaiProvider, gpt) };
    delete (noUrl as { url?: string }).url;
    await expect(dispatch(noUrl)).rejects.toMatchObject({ code: "INVALID_CONFIG" });
  });

  it("surfaces Retry-After on a 429 as retryAfterMs", async () => {
    const fetchImpl = (() =>
      Promise.resolve({
        status: 429,
        body: null,
        headers: { get: (name: string) => (name === "retry-after" ? "2" : null) },
        json: () => Promise.resolve({}),
      } as unknown as Response)) as unknown as typeof fetch;
    const dispatch = createFetchDispatch({ fetch: fetchImpl });
    const result = await dispatch(call(openaiProvider, gpt));
    expect(result.status).toBe(429);
    expect(result.retryAfterMs).toBe(2000);
  });
});

describe("loaders", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "caduceus-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function fixture(name: string, value: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  }

  it("loads providers and models", () => {
    const providersPath = fixture("providers.json", [
      { id: "openai", shape: "openai", baseUrl: "https://api.openai.com/v1" },
    ]);
    const modelsPath = fixture("models.json", [
      {
        id: "gpt",
        provider: "openai",
        model: "gpt-5",
        cost: { inputPerMTok: 5, outputPerMTok: 15 },
        quality: 0.9,
      },
    ]);
    expect(loadProviders(providersPath)).toHaveLength(1);
    const loaded = loadModels(modelsPath);
    expect(loaded[0]?.model).toBe("gpt-5");
  });

  it("loads a request with optional fields", () => {
    const path = fixture("request.json", {
      messages: [{ role: "user", content: "hi" }],
      maxOutputTokens: 64,
      temperature: 0.3,
    });
    const request = loadRequest(path);
    expect(request.messages).toHaveLength(1);
    expect(request.maxOutputTokens).toBe(64);
    expect(request.temperature).toBe(0.3);
  });

  it("loads a saved trace", () => {
    const path = fixture("trace.json", { request: "r", strategy: "cost-first", attempts: [] });
    expect(loadTrace(path).attempts).toEqual([]);
  });

  it("rejects malformed inputs", () => {
    expect(() => loadProviders(fixture("bad-p.json", { not: "array" }))).toThrowError(/array of providers/);
    expect(() => loadModels(fixture("bad-m.json", [{ id: "x" }]))).toThrowError(/provider must be a string/);
    expect(() => loadRequest(fixture("bad-r.json", { messages: [] }))).toThrowError(/non-empty array/);
    expect(() =>
      loadRequest(fixture("bad-role.json", { messages: [{ role: "x", content: "y" }] })),
    ).toThrowError(/role is invalid/);
    expect(() => loadTrace(fixture("bad-t.json", { nope: true }))).toThrowError(/attempts array/);
    expect(() => readJsonFile(fixture("bad.json", "{not json"))).toThrowError(/invalid JSON/);
    expect(() => readJsonFile(join(dir, "missing.json"))).toThrowError(/cannot read file/);
  });
});
