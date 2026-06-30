// Adoption adapters, the two-line bridges that make Caduceus drop into what already exists. `dispatchFromVercel`
// and `dispatchFromOpenAIChat` wrap a Vercel AI SDK call or an OpenAI-style chat function as the injected
// Dispatch; `respondWith` and `streamWith` let any custom dispatch hand back a normalized result. The router is
// also exposed two ways: `agentClientFromCaduceus` implements the @takk/coryphaeus AgentClient contract so the
// transport feeds the orchestrator's agent pool, and `createTransportTool` exposes routing as a framework-agnostic
// tool ready to register with an MCP server or any tool-calling API. No provider SDK is imported; the seam is data.

import { encodeResponse, streamChunksOf } from "../codec/index.js";
import { invariant } from "../errors.js";
import { isStrategyKind } from "../strategy/index.js";
import type { Caduceus, RouteOptions } from "../transport/index.js";
import type {
  ChatRequest,
  ChatResponse,
  Dispatch,
  DispatchResult,
  FinishReason,
  Message,
  ModelId,
  ProviderCall,
  RouteResult,
  StrategyKind,
  ToolCall,
} from "../types.js";

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

/** Wrap a normalized response as a JSON dispatch result, shaped for the call's provider. */
export function respondWith(call: ProviderCall, response: ChatResponse): DispatchResult {
  return { kind: "json", status: 200, body: encodeResponse(call.shape, response, call.model) };
}

/** Wrap a normalized response as a streaming dispatch result, shaped for the call's provider. */
export function streamWith(call: ProviderCall, response: ChatResponse): DispatchResult {
  return { kind: "stream", status: 200, chunks: fromArray(streamChunksOf(call.shape, response)) };
}

function normalizeFinish(reason: unknown): FinishReason {
  switch (reason) {
    case "stop":
    case "length":
    case "content-filter":
    case "error":
      return reason;
    case "tool-calls":
    case "tool_calls":
      return "tool-calls";
    default:
      return "unknown";
  }
}

/** The minimal message view passed to a chat or generate function: a role and content string. */
export interface SimpleMessage {
  readonly role: string;
  readonly content: string;
}

function simpleMessages(request: ChatRequest): SimpleMessage[] {
  return request.messages.map((message) => ({ role: message.role, content: message.content }));
}

/** The result a Vercel AI SDK style generate function returns, read flexibly. */
export interface VercelLikeResult {
  readonly text?: string;
  readonly content?: string;
  readonly toolCalls?: readonly {
    id?: string;
    toolCallId?: string;
    toolName?: string;
    name?: string;
    args?: unknown;
    arguments?: unknown;
  }[];
  readonly finishReason?: string;
  readonly usage?: {
    promptTokens?: number;
    completionTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  };
}

/** A Vercel AI SDK style generate function, e.g. a closure over `generateText`. */
export type VercelGenerate = (input: {
  model: string;
  messages: SimpleMessage[];
  maxOutputTokens?: number;
  temperature?: number;
}) => Promise<VercelLikeResult>;

function toolCallsFromVercel(result: VercelLikeResult): ToolCall[] {
  if (result.toolCalls === undefined) {
    return [];
  }
  return result.toolCalls.map((call, index) => ({
    id: call.id ?? call.toolCallId ?? `call_${index}`,
    name: call.name ?? call.toolName ?? "",
    arguments:
      typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.args ?? call.arguments ?? {}),
  }));
}

function responseFromVercel(result: VercelLikeResult): ChatResponse {
  const usage = result.usage ?? {};
  const toolCalls = toolCallsFromVercel(result);
  return {
    text: result.text ?? result.content ?? "",
    toolCalls,
    finishReason:
      result.finishReason !== undefined
        ? normalizeFinish(result.finishReason)
        : toolCalls.length > 0
          ? "tool-calls"
          : "stop",
    usage: {
      inputTokens: usage.inputTokens ?? usage.promptTokens ?? 0,
      outputTokens: usage.outputTokens ?? usage.completionTokens ?? 0,
      cachedTokens: usage.cachedInputTokens ?? 0,
    },
  };
}

/** Bridge a Vercel AI SDK style generate function into a {@link Dispatch}. Register the models as openai-compatible. */
export function dispatchFromVercel(generate: VercelGenerate): Dispatch {
  return async (call) => {
    const input: {
      model: string;
      messages: SimpleMessage[];
      maxOutputTokens?: number;
      temperature?: number;
    } = {
      model: call.model.model,
      messages: simpleMessages(call.request),
    };
    if (call.request.maxOutputTokens !== undefined) {
      input.maxOutputTokens = call.request.maxOutputTokens;
    }
    if (call.request.temperature !== undefined) {
      input.temperature = call.request.temperature;
    }
    const response = responseFromVercel(await generate(input));
    return call.stream ? streamWith(call, response) : respondWith(call, response);
  };
}

/** An OpenAI-style chat completion function that takes the encoded body and returns the response JSON. */
export type OpenAIChat = (body: unknown, options: { signal?: AbortSignal }) => Promise<unknown>;

/** Bridge an OpenAI-style chat function into a {@link Dispatch}. Use with openai or openai-compatible providers. */
export function dispatchFromOpenAIChat(chat: OpenAIChat): Dispatch {
  return async (call) => {
    invariant(
      call.shape === "openai" || call.shape === "openai-compatible",
      "INVALID_SHAPE",
      "dispatchFromOpenAIChat only handles openai and openai-compatible providers",
    );
    const body = await chat(call.body, call.signal !== undefined ? { signal: call.signal } : {});
    return { kind: "json", status: 200, body };
  };
}

/**
 * Wrap a per-key dispatch factory into one {@link Dispatch} that rotates through a key pool, advancing on every
 * call. Paired with the router's same-model retry, a rate-limit (429) on one key triggers a retry that presents the
 * next key, the @takk/keymesh integration seam without a hard dependency. The pool is fixed by the host, never the
 * caller; supply a pool managed by @takk/keymesh for rotation and rate-limit recovery in production.
 */
export function withKeyRotation(makeDispatch: (key: string) => Dispatch, keys: readonly string[]): Dispatch {
  invariant(keys.length > 0, "INVALID_CONFIG", "withKeyRotation requires a non-empty key pool");
  const pool = [...keys];
  let cursor = 0;
  return (call) => {
    const key = pool[cursor % pool.length] as string;
    cursor = (cursor + 1) % pool.length;
    return makeDispatch(key)(call);
  };
}

// ----------------------------------------------------------------------------------------------------------------
// The @takk/coryphaeus AgentClient bridge
// ----------------------------------------------------------------------------------------------------------------

/** A prior contribution, structurally compatible with the orchestrator's AgentContribution. */
export interface ClientContribution {
  readonly content: string;
}

/** An invocation, structurally compatible with the @takk/coryphaeus AgentInvocation. */
export interface ClientInvocation {
  readonly role: string;
  readonly task: string;
  readonly system: string;
  readonly agent: { readonly id: string; readonly model?: string };
  readonly priorContributions: readonly ClientContribution[];
}

/** A result, structurally compatible with the orchestrator's AgentResult. */
export interface ClientResult {
  readonly content: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
}

/** An AgentClient, structurally compatible with the @takk/coryphaeus AgentClient. */
export interface AgentClientLike {
  invoke(invocation: ClientInvocation): Promise<ClientResult>;
}

/** Options for {@link agentClientFromCaduceus}. */
export interface AgentClientOptions {
  /** Pin each invocation to specific model ids; default lets the strategy pick from the whole pool. */
  readonly modelsFor?: (invocation: ClientInvocation) => readonly ModelId[];
  /** A hard per-invocation USD ceiling. */
  readonly budgetUsd?: number;
}

function requestFromInvocation(invocation: ClientInvocation): ChatRequest {
  const messages: Message[] = [];
  if (invocation.system.length > 0) {
    messages.push({ role: "system", content: invocation.system });
  }
  for (const contribution of invocation.priorContributions) {
    messages.push({ role: "assistant", content: contribution.content });
  }
  messages.push({ role: "user", content: invocation.task });
  return { messages };
}

/**
 * Adapt a Caduceus transport into an AgentClient that satisfies the @takk/coryphaeus contract, so the orchestrator
 * routes every agent invocation through the transport's strategies, breakers, and budgets. This is how Caduceus
 * feeds the @takk/coryphaeus agent pool, with no hard dependency on the orchestrator package.
 */
export function agentClientFromCaduceus(
  transport: Caduceus,
  options: AgentClientOptions = {},
): AgentClientLike {
  return {
    async invoke(invocation: ClientInvocation): Promise<ClientResult> {
      const request = requestFromInvocation(invocation);
      const routeOptions: RouteOptions = {
        ...(options.modelsFor !== undefined ? { models: options.modelsFor(invocation) } : {}),
        ...(options.budgetUsd !== undefined ? { budgetUsd: options.budgetUsd } : {}),
      };
      const result = await transport.complete(request, routeOptions);
      return {
        content: result.response.text,
        inputTokens: result.response.usage.inputTokens,
        outputTokens: result.response.usage.outputTokens,
        cachedTokens: result.response.usage.cachedTokens,
      };
    },
  };
}

// ----------------------------------------------------------------------------------------------------------------
// The framework-agnostic routing tool
// ----------------------------------------------------------------------------------------------------------------

/** The tool name exposed to MCP servers and tool-calling APIs. */
export const ROUTE_TOOL_NAME = "caduceus_route";

/** A framework-agnostic tool descriptor: a name, a description, a JSON Schema, and a JSON-safe handler. */
export interface TransportTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  handler(input: unknown): Promise<unknown>;
}

/** The JSON Schema describing the routing tool's input. */
export function describeRouteTool(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      messages: {
        type: "array",
        items: {
          type: "object",
          properties: { role: { type: "string" }, content: { type: "string" } },
          required: ["role", "content"],
        },
      },
      strategy: { type: "string" },
      budgetUsd: { type: "number" },
      models: { type: "array", items: { type: "string" } },
    },
    required: ["messages"],
  };
}

function asObject(value: unknown): Record<string, unknown> {
  invariant(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "INVALID_REQUEST",
    "tool input must be an object",
  );
  return value as Record<string, unknown>;
}

/** Defensively parse model-supplied tool input into a request and route options; the pool is fixed by the host. */
export function parseRouteToolInput(input: unknown): { request: ChatRequest; options: RouteOptions } {
  const root = asObject(input);
  const rawMessages = root["messages"];
  invariant(
    Array.isArray(rawMessages) && rawMessages.length > 0,
    "INVALID_REQUEST",
    "messages must be a non-empty array",
  );
  const messages: Message[] = rawMessages.map((raw, index) => {
    const row = asObject(raw);
    const role = row["role"];
    const content = row["content"];
    invariant(
      role === "system" || role === "user" || role === "assistant" || role === "tool",
      "INVALID_REQUEST",
      `message ${index} has an invalid role`,
    );
    invariant(typeof content === "string", "INVALID_REQUEST", `message ${index} content must be a string`);
    return { role, content };
  });
  const options: RouteOptions = {};
  const strategy = root["strategy"];
  if (strategy !== undefined) {
    invariant(isStrategyKind(strategy), "INVALID_STRATEGY", `unknown strategy ${String(strategy)}`);
    (options as { strategy?: StrategyKind }).strategy = strategy;
  }
  const budgetUsd = root["budgetUsd"];
  if (budgetUsd !== undefined) {
    invariant(
      typeof budgetUsd === "number" && Number.isFinite(budgetUsd) && budgetUsd >= 0,
      "INVALID_REQUEST",
      "budgetUsd must be a non-negative number",
    );
    (options as { budgetUsd?: number }).budgetUsd = budgetUsd;
  }
  const models = root["models"];
  if (models !== undefined) {
    invariant(
      Array.isArray(models) && models.every((id) => typeof id === "string" && id.length > 0),
      "INVALID_REQUEST",
      "models must be an array of strings",
    );
    (options as { models?: readonly ModelId[] }).models = models as ModelId[];
  }
  return { request: { messages }, options };
}

/** Deep-clone a value into plain JSON, dropping functions and undefined members. */
export function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function summarizeRoute(result: RouteResult): Record<string, unknown> {
  return {
    text: result.response.text,
    toolCalls: result.response.toolCalls,
    finishReason: result.response.finishReason,
    winner: result.winner,
    strategy: result.strategy,
    totalCostUsd: result.totalCostUsd,
    attempts: result.attempts,
    usage: result.response.usage,
  };
}

/** Expose a transport as a framework-agnostic routing tool with a defensive handler. */
export function createTransportTool(
  transport: Caduceus,
  description = "Route a chat request across providers with Caduceus.",
): TransportTool {
  return {
    name: ROUTE_TOOL_NAME,
    description,
    parameters: describeRouteTool(),
    async handler(input: unknown): Promise<unknown> {
      const { request, options } = parseRouteToolInput(input);
      const result = await transport.complete(request, options);
      return toJsonSafe(summarizeRoute(result));
    },
  };
}
