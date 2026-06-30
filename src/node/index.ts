// The Node entry. It re-exports the full node-free core and adds the one thing the core deliberately lacks: a real
// transport. `createFetchDispatch` performs the actual HTTP with the global fetch, building the right URL for each
// provider shape and parsing Server-Sent Events into the raw chunk objects the codec normalizes. It also adds disk
// loaders so a service can read a provider roster, a model roster, a request, or a saved trace from JSON, each
// defensively validated through the same constructors the library uses. For edge runtimes import `@takk/caduceus/edge`.

import { readFileSync } from "node:fs";
import { CaduceusError, invariant } from "../errors.js";
import { defineModel, defineProvider } from "../provider/index.js";
import type {
  ChatRequest,
  CostProfile,
  Dispatch,
  Message,
  ModelDescriptor,
  ProviderCall,
  ProviderDescriptor,
  ProviderShape,
  RouteAttempt,
} from "../types.js";

export * from "../index.js";

/** Options for {@link createFetchDispatch}. */
export interface FetchDispatchOptions {
  /** The fetch implementation; defaults to the global `fetch`, injectable for tests. */
  readonly fetch?: typeof fetch;
  /** Per-call headers, typically the provider credential (Authorization, x-api-key, x-goog-api-key). */
  readonly auth?: (call: ProviderCall) => Record<string, string>;
  /** Static headers merged into every request. */
  readonly headers?: Record<string, string>;
  /** Override the URL built for a call. */
  readonly pathFor?: (call: ProviderCall) => string;
}

function defaultUrl(call: ProviderCall): string {
  const base = call.url;
  invariant(
    typeof base === "string" && base.length > 0,
    "INVALID_CONFIG",
    `provider ${call.provider.id} has no baseUrl`,
  );
  const trimmed = base.replace(/\/+$/, "");
  switch (call.shape) {
    case "openai":
    case "openai-compatible":
      return `${trimmed}/chat/completions`;
    case "anthropic":
      return `${trimmed}/messages`;
    case "gemini": {
      const verb = call.stream ? "streamGenerateContent?alt=sse" : "generateContent";
      return `${trimmed}/models/${call.model.model}:${verb}`;
    }
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(call.shape)}`);
  }
}

async function* emptyChunks(): AsyncIterable<unknown> {
  // No frames: used when a streaming request returned an error status or no body.
}

async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data.length > 0 && data !== "[DONE]") {
            try {
              yield JSON.parse(data) as unknown;
            } catch {
              // Ignore a malformed SSE frame rather than aborting the whole stream.
            }
          }
        }
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Parse an HTTP `Retry-After` header (delta-seconds or an HTTP date) into milliseconds, or undefined. */
function parseRetryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (value === null) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }
  const when = Date.parse(value);
  if (Number.isFinite(when)) {
    return Math.max(0, when - Date.now());
  }
  return undefined;
}

/**
 * The real transport: an HTTP {@link Dispatch} over the global fetch. The core stays node-free; this is where the
 * bytes actually move. It builds the chat-completions, messages, or generateContent URL for the call's shape, sends
 * the codec-encoded body, and for a streaming call parses SSE frames into the raw chunk objects the codec decodes.
 * On a rate-limit (HTTP 429) it surfaces the parsed `Retry-After` as `retryAfterMs` so the router can honor it.
 */
export function createFetchDispatch(options: FetchDispatchOptions = {}): Dispatch {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  invariant(typeof fetchImpl === "function", "INVALID_CONFIG", "no fetch implementation is available");
  return async (call) => {
    const url = options.pathFor?.(call) ?? defaultUrl(call);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...options.headers,
      ...(options.auth?.(call) ?? {}),
    };
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(call.body),
      ...(call.signal !== undefined ? { signal: call.signal } : {}),
    });
    const retryAfterMs = response.status === 429 ? parseRetryAfter(response.headers) : undefined;
    const retryAfter = retryAfterMs !== undefined ? { retryAfterMs } : {};
    if (!call.stream) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = undefined;
      }
      return { kind: "json", status: response.status, body: parsed, ...retryAfter };
    }
    if (response.status >= 400 || response.body === null) {
      return { kind: "stream", status: response.status, chunks: emptyChunks(), ...retryAfter };
    }
    return { kind: "stream", status: response.status, chunks: parseSse(response.body) };
  };
}

function readTextFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CaduceusError("INVALID_CONFIG", `cannot read file ${path}: ${(error as Error).message}`);
  }
}

/** Read and parse a JSON file, throwing a typed error on a read or parse failure. */
export function readJsonFile(path: string): unknown {
  const text = readTextFile(path);
  try {
    return JSON.parse(text);
  } catch {
    throw new CaduceusError("INVALID_CONFIG", `invalid JSON in ${path}`);
  }
}

/** Load a provider roster from a JSON array of provider descriptors, validated through {@link defineProvider}. */
export function loadProviders(path: string): ProviderDescriptor[] {
  const data = readJsonFile(path);
  invariant(Array.isArray(data), "INVALID_PROVIDER", `${path} must be a JSON array of providers`);
  return data.map((raw, index) => {
    invariant(
      typeof raw === "object" && raw !== null,
      "INVALID_PROVIDER",
      `provider ${index} must be an object`,
    );
    const row = raw as Record<string, unknown>;
    invariant(typeof row["id"] === "string", "INVALID_PROVIDER", `provider ${index} id must be a string`);
    invariant(
      typeof row["shape"] === "string",
      "INVALID_PROVIDER",
      `provider ${index} shape must be a string`,
    );
    return defineProvider({
      id: row["id"],
      shape: row["shape"] as ProviderShape,
      ...(typeof row["baseUrl"] === "string" ? { baseUrl: row["baseUrl"] } : {}),
      ...(typeof row["label"] === "string" ? { label: row["label"] } : {}),
    });
  });
}

/** Load a model roster from a JSON array of model descriptors, validated through {@link defineModel}. */
export function loadModels(path: string): ModelDescriptor[] {
  const data = readJsonFile(path);
  invariant(Array.isArray(data), "INVALID_MODEL", `${path} must be a JSON array of models`);
  return data.map((raw, index) => {
    invariant(typeof raw === "object" && raw !== null, "INVALID_MODEL", `model ${index} must be an object`);
    const row = raw as Record<string, unknown>;
    invariant(typeof row["id"] === "string", "INVALID_MODEL", `model ${index} id must be a string`);
    invariant(
      typeof row["provider"] === "string",
      "INVALID_MODEL",
      `model ${index} provider must be a string`,
    );
    invariant(typeof row["model"] === "string", "INVALID_MODEL", `model ${index} model must be a string`);
    invariant(
      typeof row["cost"] === "object" && row["cost"] !== null,
      "INVALID_MODEL",
      `model ${index} cost must be an object`,
    );
    return defineModel({
      id: row["id"],
      provider: row["provider"],
      model: row["model"],
      cost: row["cost"] as CostProfile,
      ...(typeof row["quality"] === "number" ? { quality: row["quality"] } : {}),
      ...(typeof row["latencyHint"] === "number" ? { latencyHint: row["latencyHint"] } : {}),
      ...(typeof row["weight"] === "number" ? { weight: row["weight"] } : {}),
      ...(typeof row["contextWindow"] === "number" ? { contextWindow: row["contextWindow"] } : {}),
    });
  });
}

/** Load a chat request from a JSON object with a `messages` array. */
export function loadRequest(path: string): ChatRequest {
  const data = readJsonFile(path);
  invariant(typeof data === "object" && data !== null, "INVALID_REQUEST", `${path} must be a JSON object`);
  const row = data as Record<string, unknown>;
  const rawMessages = row["messages"];
  invariant(
    Array.isArray(rawMessages) && rawMessages.length > 0,
    "INVALID_REQUEST",
    "request messages must be a non-empty array",
  );
  const messages: Message[] = rawMessages.map((raw, index) => {
    invariant(
      typeof raw === "object" && raw !== null,
      "INVALID_REQUEST",
      `message ${index} must be an object`,
    );
    const message = raw as Record<string, unknown>;
    const role = message["role"];
    const content = message["content"];
    invariant(
      role === "system" || role === "user" || role === "assistant" || role === "tool",
      "INVALID_REQUEST",
      `message ${index} role is invalid`,
    );
    invariant(typeof content === "string", "INVALID_REQUEST", `message ${index} content must be a string`);
    return { role, content };
  });
  const request: ChatRequest = { messages };
  if (typeof row["maxOutputTokens"] === "number") {
    (request as { maxOutputTokens?: number }).maxOutputTokens = row["maxOutputTokens"];
  }
  if (typeof row["temperature"] === "number") {
    (request as { temperature?: number }).temperature = row["temperature"];
  }
  return request;
}

/** A loadable trace view for rendering: a request id, strategy, and the attempt array. */
export interface LoadedTrace {
  readonly request: string;
  readonly strategy: string;
  readonly attempts: readonly RouteAttempt[];
  readonly winner?: { readonly model: string; readonly provider: string };
  readonly totalCostUsd?: number;
}

/** Load a saved route trace (or full route result) from a JSON file, validating the attempt array exists. */
export function loadTrace(path: string): LoadedTrace {
  const data = readJsonFile(path);
  invariant(typeof data === "object" && data !== null, "INVALID_SNAPSHOT", `${path} must be a JSON object`);
  const row = data as Record<string, unknown>;
  invariant(Array.isArray(row["attempts"]), "INVALID_SNAPSHOT", "trace file must have an attempts array");
  return data as unknown as LoadedTrace;
}
