// Shared fixtures for the Caduceus test suite: a small pool of providers covering every wire shape and models
// covering a cost and quality spread, plus a recording dispatch that returns deterministic, shape-correct
// responses with configurable per-model failure and latency, so the whole router runs offline and reproducibly.

import { encodeResponse } from "../src/codec/index.js";
import { defineModel, defineProvider } from "../src/provider/index.js";
import type {
  ChatRequest,
  ChatResponse,
  Dispatch,
  DispatchResult,
  ModelDescriptor,
  ProviderCall,
  ProviderDescriptor,
} from "../src/types.js";

export const openaiProvider: ProviderDescriptor = defineProvider({
  id: "openai",
  shape: "openai",
  baseUrl: "https://api.openai.com/v1",
  label: "OpenAI",
});

export const anthropicProvider: ProviderDescriptor = defineProvider({
  id: "anthropic",
  shape: "anthropic",
  baseUrl: "https://api.anthropic.com/v1",
});

export const geminiProvider: ProviderDescriptor = defineProvider({
  id: "google",
  shape: "gemini",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
});

export const compatibleProvider: ProviderDescriptor = defineProvider({
  id: "local",
  shape: "openai-compatible",
  baseUrl: "http://localhost:8080/v1",
});

export const gpt: ModelDescriptor = defineModel({
  id: "gpt",
  provider: "openai",
  model: "gpt-5",
  cost: { inputPerMTok: 5, outputPerMTok: 15 },
  quality: 0.9,
  latencyHint: 800,
});

export const sonnet: ModelDescriptor = defineModel({
  id: "sonnet",
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  cost: { inputPerMTok: 3, outputPerMTok: 15, cachedPerMTok: 0.3 },
  quality: 0.85,
  latencyHint: 600,
});

export const flash: ModelDescriptor = defineModel({
  id: "flash",
  provider: "google",
  model: "gemini-flash",
  cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 },
  quality: 0.6,
  latencyHint: 300,
});

export const localModel: ModelDescriptor = defineModel({
  id: "local",
  provider: "local",
  model: "llama-local",
  cost: { inputPerMTok: 0, outputPerMTok: 0 },
  quality: 0.5,
  latencyHint: 200,
  weight: 0.2,
});

export const providers: readonly ProviderDescriptor[] = [
  openaiProvider,
  anthropicProvider,
  geminiProvider,
  compatibleProvider,
];

export const models: readonly ModelDescriptor[] = [gpt, sonnet, flash, localModel];

export const sampleRequest: ChatRequest = {
  messages: [
    { role: "system", content: "You are terse." },
    { role: "user", content: "Name one transport strategy." },
  ],
};

/** A mutable fake clock, injected so latency and breaker timing are deterministic. */
export interface FakeClock {
  now(): number;
  advance(ms: number): void;
  set(ms: number): void;
}

export function fakeClock(start = 1000): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
  };
}

/** A recording dispatch and the calls it saw. */
export interface RecordingDispatch {
  dispatch: Dispatch;
  calls: ProviderCall[];
}

/** Options for {@link recordingDispatch}. */
export interface RecordingOptions {
  /** Model ids that should reject, to exercise failover and breakers. */
  readonly failIds?: readonly string[];
  /** Model ids that should return an HTTP error status, to exercise the status check. */
  readonly errorStatusIds?: readonly string[];
  /** A fixed answer; default echoes the model id. */
  readonly answer?: string;
  /** A clock to advance by `latency` on each call, to simulate measured latency. */
  readonly clock?: FakeClock;
  /** Milliseconds to advance the clock per call. */
  readonly latency?: number;
}

/** A deterministic dispatch that returns shape-correct responses, with configurable failure and latency. */
export function recordingDispatch(options: RecordingOptions = {}): RecordingDispatch {
  const calls: ProviderCall[] = [];
  const failIds = new Set(options.failIds ?? []);
  const errorStatusIds = new Set(options.errorStatusIds ?? []);
  const dispatch: Dispatch = (call) => {
    calls.push(call);
    if (options.clock !== undefined && options.latency !== undefined) {
      options.clock.advance(options.latency);
    }
    if (failIds.has(call.model.id)) {
      return Promise.reject(new Error(`forced failure for ${call.model.id}`));
    }
    const response: ChatResponse = {
      text: options.answer ?? `answer from ${call.model.id}`,
      toolCalls: [],
      finishReason: "stop",
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0 },
    };
    const body = encodeResponse(call.shape, response, call.model);
    const status = errorStatusIds.has(call.model.id) ? 503 : 200;
    return Promise.resolve({ kind: "json", status, body } satisfies DispatchResult);
  };
  return { dispatch, calls };
}
