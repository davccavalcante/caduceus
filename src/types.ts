// The shared vocabulary of Caduceus. Branded identifiers keep a ProviderId from being confused with a ModelId or
// a RequestId at the type level while remaining plain strings at runtime. The injectable Dispatch is the seam that
// keeps the core provider-agnostic, node-free, and testable offline: the routing logic lives here, the real
// network call lives in the developer's dispatch (or the Node fetch dispatch), and tests pass a deterministic mock.

declare const providerBrand: unique symbol;
declare const modelBrand: unique symbol;
declare const requestBrand: unique symbol;

/** A branded provider (an endpoint family with one wire shape) identifier. */
export type ProviderId = string & { readonly [providerBrand]: "ProviderId" };
/** A branded model (a routing candidate offered by a provider) identifier. */
export type ModelId = string & { readonly [modelBrand]: "ModelId" };
/** A branded route-request identifier. */
export type RequestId = string & { readonly [requestBrand]: "RequestId" };

/** The wire-format family a provider speaks. The codec normalizes each of these to one shared vocabulary. */
export type ProviderShape = "openai" | "anthropic" | "gemini" | "openai-compatible";

/** Per-million-token costs in USD, used for forecasting and budget enforcement. */
export interface CostProfile {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  /** Cost of a cached input token, defaults to `inputPerMTok` when omitted. */
  readonly cachedPerMTok?: number;
}

/** A provider: an endpoint family with a wire shape, the home of the per-shape compatibility matrix. */
export interface ProviderDescriptor {
  readonly id: ProviderId;
  readonly shape: ProviderShape;
  /** The base URL the Node fetch dispatch targets; unused by the core and by offline dispatches. */
  readonly baseUrl?: string;
  /** A human label for traces and the CLI. */
  readonly label?: string;
}

/** A registered model: a routing candidate, treated as a black box, with the metadata strategies sort on. */
export interface ModelDescriptor {
  readonly id: ModelId;
  readonly provider: ProviderId;
  /** The model name sent on the wire. */
  readonly model: string;
  /** The token cost model; required for budgeting, forecasting, and cost-ordered strategies. */
  readonly cost: CostProfile;
  /** A relative quality weight in (0, 1], used by quality-first and weighted strategies. Default 0.5. */
  readonly quality?: number;
  /** A relative latency hint (lower is faster), used by latency-first ordering. Default 0. */
  readonly latencyHint?: number;
  /** A relative selection weight for the weighted strategy; defaults to `quality`. */
  readonly weight?: number;
  /** The model's context window in tokens, advisory metadata for callers. */
  readonly contextWindow?: number;
}

/** The role a message plays in a conversation, normalized across providers. */
export type MessageRole = "system" | "user" | "assistant" | "tool";

/** A provider-agnostic tool definition. `parameters` is a JSON Schema object. */
export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

/** A normalized tool call a model asked for. `arguments` is the raw JSON string the model emitted. */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/** A normalized message. Tool calls ride on an assistant message; a tool result rides on a tool message. */
export interface Message {
  readonly role: MessageRole;
  readonly content: string;
  /** Tool calls requested by an assistant message. */
  readonly toolCalls?: readonly ToolCall[];
  /** The id of the tool call a `tool` message is responding to. */
  readonly toolCallId?: string;
  /** The tool name a `tool` message is responding to, when the provider needs it. */
  readonly name?: string;
}

/** How a model should treat the tool list: pick freely, never, must call one, or must call a specific tool. */
export type ToolChoice = "auto" | "none" | "required" | { readonly name: string };

/** Why a generation stopped, normalized across providers. */
export type FinishReason = "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown";

/** A normalized chat request: the one provider-agnostic input the codec encodes for any shape. */
export interface ChatRequest {
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolDefinition[];
  readonly toolChoice?: ToolChoice;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stop?: readonly string[];
  /** Free-form string metadata passed through to providers that accept it. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/** A token count split into uncached input, output, and cached input. */
export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
}

/** A normalized chat response: text, any tool calls, the finish reason, and the token usage. */
export interface ChatResponse {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly finishReason: FinishReason;
  readonly usage: TokenUsage;
}

/**
 * A normalized streaming event. The codec turns OpenAI chunk deltas, Anthropic content-block events, and Gemini
 * partial candidates into this one typed async iterable, so a caller consumes any provider through one switch.
 */
export type StreamEvent =
  | { readonly type: "start" }
  | { readonly type: "text-delta"; readonly text: string }
  | {
      readonly type: "tool-call-delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
    }
  | { readonly type: "finish"; readonly finishReason: FinishReason; readonly usage?: TokenUsage }
  | { readonly type: "error"; readonly message: string };

/**
 * A fully encoded provider call handed to a {@link Dispatch}. The core builds this; the dispatch performs the
 * actual transport. The normalized `request` rides along so an offline or instrumenting dispatch can inspect it
 * without re-parsing the shape-specific `body`.
 */
export interface ProviderCall {
  readonly provider: ProviderDescriptor;
  readonly model: ModelDescriptor;
  readonly shape: ProviderShape;
  readonly stream: boolean;
  /** The provider-shaped request body produced by the codec. */
  readonly body: unknown;
  /** The normalized request, for dispatches that want it (offline echo, instrumentation). */
  readonly request: ChatRequest;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

/**
 * What a {@link Dispatch} returns: a decoded JSON body, or a raw chunk iterable the codec normalizes. On a rate-limit
 * (HTTP 429), a dispatch may report `retryAfterMs` parsed from the provider's `Retry-After` header so the router can
 * honor the provider's own backoff before retrying the same model.
 */
export type DispatchResult =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown; readonly retryAfterMs?: number }
  | {
      readonly kind: "stream";
      readonly status: number;
      readonly chunks: AsyncIterable<unknown>;
      readonly retryAfterMs?: number;
    };

/**
 * The injectable transport. The core never speaks HTTP; it hands an encoded {@link ProviderCall} to this function
 * and gets a result back, so the same routing logic runs against OpenAI, Anthropic, Gemini, an OpenAI-compatible
 * gateway, the Node fetch dispatch, or a deterministic offline mock.
 */
export type Dispatch = (call: ProviderCall) => Promise<DispatchResult>;

/** The seven routing strategies, the configurable opposite of a black-box gateway. */
export type StrategyKind =
  | "cost-then-quality"
  | "cost-first"
  | "quality-first"
  | "latency-first"
  | "weighted"
  | "round-robin"
  | "sequential-cascade";

/** A reference to a chosen candidate. */
export interface ModelRef {
  readonly model: ModelId;
  readonly provider: ProviderId;
}

/** One ordered candidate in a route plan, with its forecast cost. */
export interface RouteCandidate {
  readonly model: ModelId;
  readonly provider: ProviderId;
  readonly shape: ProviderShape;
  readonly estimatedCostUsd: number;
}

/** The strategy's ordering of candidates for a request, with the forecast cost of the first attempt. */
export interface RoutePlan {
  readonly strategy: StrategyKind;
  readonly candidates: readonly RouteCandidate[];
  readonly estimatedCostUsd: number;
}

/** The state of a model's circuit breaker. */
export type BreakerState = "closed" | "open" | "half-open";

/** How a single routing attempt ended. */
export type AttemptOutcome = "success" | "failure" | "skipped-open" | "skipped-budget";

/** One attempt the router made on a candidate, the per-step transparency the gateway hides. */
export interface RouteAttempt {
  readonly model: ModelId;
  readonly provider: ProviderId;
  readonly shape: ProviderShape;
  readonly outcome: AttemptOutcome;
  readonly breakerState: BreakerState;
  readonly latencyMs?: number;
  readonly costUsd?: number;
  readonly error?: string;
  /** How many times the same model was retried on rate-limit (429) before this outcome. */
  readonly retries?: number;
  /** Total milliseconds waited honoring Retry-After or backoff across those retries. */
  readonly waitedMs?: number;
}

/** The full result of a non-streaming route: the answer, which model produced it, and every attempt. */
export interface RouteResult {
  readonly request: RequestId;
  readonly strategy: StrategyKind;
  readonly response: ChatResponse;
  readonly winner: ModelRef;
  readonly attempts: readonly RouteAttempt[];
  readonly totalCostUsd: number;
}

/** The result of a streaming route: the winner, the attempts so far, and the normalized event stream. */
export interface StreamRouteResult {
  readonly request: RequestId;
  readonly strategy: StrategyKind;
  readonly winner: ModelRef;
  readonly attempts: readonly RouteAttempt[];
  readonly stream: AsyncIterable<StreamEvent>;
}
