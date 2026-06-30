# @takk/caduceus - Technical Specification

**Version:** 1.0.0
**Status:** Stable
**License:** Apache-2.0

Caduceus is a provider-agnostic transport and routing layer for large language models. It normalizes the request, response, streaming, and tool-call shapes of OpenAI, Anthropic, and Gemini into one typed vocabulary, then routes each request across a pool of heterogeneous models by a configurable strategy, with per-model circuit breakers, hard USD budgets, automatic failover, and an auditable route trace. The core is node-free and speaks no provider API directly; the network call lives behind an injectable `Dispatch`.

It is Massive Intelligence (IM) infrastructure: the transport over which non-human entities (MAIC, HIMs, NHEs) route across model providers on their own infrastructure, with their own keys, for automation beyond OpenClaw, Hermes Agent, and Claude Code.

This document specifies the public surface. The normative behavior is the test suite (159 tests). The reference numbers are produced by the benchmark, never asserted from intuition.

## 1. Design invariants

- **Zero required runtime dependencies.** `@takk/keymesh` and `@takk/coryphaeus` are optional peers.
- **Node-free core.** The trace seal uses the Web Crypto API. The only entry that imports a Node built-in is `@takk/caduceus/node`, which also bundles the one real transport (`fetch`).
- **Injectable transport.** The core builds an encoded `ProviderCall` and hands it to a `Dispatch`; it never opens a socket itself. This keeps it provider-agnostic, edge-portable, and offline-testable.
- **Strict TypeScript 6.** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, `useUnknownInCatchVariables`, `verbatimModuleSyntax`, `isolatedModules`.
- **Dual distribution.** ESM and CJS, with `.d.ts` and `.d.cts` per subpath.
- **Deterministic time.** Latency and breaker timing read an injectable clock; the default is the system clock.

## 2. Exports

Eleven functional subpaths plus `./package.json`.

| Subpath | Contents |
| --- | --- |
| `.` | barrel re-export of all functional modules below |
| `./transport` | `Caduceus`, `CaduceusOptions`, `RouteOptions`, `Clock` |
| `./provider` | `defineProvider`, `defineModel`, `ProviderRegistry`, id minters, ordering accessors, `isProviderShape` |
| `./codec` | `encodeRequest`, `decodeResponse`, `decodeStream`, `collectStream`, `encodeResponse`, `streamChunksOf`, `createEchoDispatch` |
| `./strategy` | `STRATEGY_KINDS`, `createStrategy`, `orderCandidates`, `isStrategyKind`, `Strategy` |
| `./breaker` | `CircuitBreaker`, `BreakerRegistry`, `BreakerConfig`, `BreakerSnapshot` |
| `./budget` | `estimateTokens`, `estimateRequestTokens`, `costOf`, `forecastUsd`, `BudgetTracker`, `ZERO_COST` |
| `./trace` | `provenanceOf`, `traceJson`, `renderTraceDot`, `renderTraceMermaid`, `sealTrace`, `verifyTraceSeal`, `sha256Hex` |
| `./adapter` | `dispatchFromVercel`, `dispatchFromOpenAIChat`, `respondWith`, `streamWith`, `agentClientFromCaduceus`, `createTransportTool`, `parseRouteToolInput`, `describeRouteTool`, `toJsonSafe`, `ROUTE_TOOL_NAME` |
| `./node` | `createFetchDispatch`, `loadProviders`, `loadModels`, `loadRequest`, `loadTrace`, `readJsonFile` (re-exports the core) |
| `./edge` | the node-free core, verbatim |

## 3. Vocabulary (`./types`, re-exported from the barrel)

Branded identifiers (`ProviderId`, `ModelId`, `RequestId`) are plain strings at runtime, distinct at the type level.

- `ProviderShape` = `"openai" | "anthropic" | "gemini" | "openai-compatible"`.
- `CostProfile` = `{ inputPerMTok, outputPerMTok, cachedPerMTok? }` in USD per million tokens.
- `ProviderDescriptor` = `{ id, shape, baseUrl?, label? }`.
- `ModelDescriptor` = `{ id, provider, model, cost, quality?, latencyHint?, weight?, contextWindow? }`.
- `Message` = `{ role, content, toolCalls?, toolCallId?, name? }` with `role` in `system | user | assistant | tool`.
- `ToolDefinition` = `{ name, description?, parameters? }`; `ToolCall` = `{ id, name, arguments }` (arguments is the raw JSON string).
- `ChatRequest` = `{ messages, tools?, toolChoice?, maxOutputTokens?, temperature?, topP?, stop?, metadata? }`.
- `ChatResponse` = `{ text, toolCalls, finishReason, usage }`; `TokenUsage` = `{ inputTokens, outputTokens, cachedTokens }`.
- `FinishReason` = `"stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown"`.
- `StreamEvent` = a discriminated union of `start`, `text-delta`, `tool-call-delta`, `finish`, `error`.
- `ProviderCall`, `DispatchResult`, `Dispatch` (the transport seam).
- `StrategyKind`, `ModelRef`, `RouteCandidate`, `RoutePlan`, `BreakerState`, `AttemptOutcome`, `RouteAttempt`, `RouteResult`, `StreamRouteResult`.

## 4. Providers and models (`./provider`)

`defineProvider` and `defineModel` validate and freeze descriptors and brand their ids. `ProviderRegistry` holds both, requires a model's provider to be registered first, and resolves a model to its provider (`providerOf`) and wire shape (`shapeOf`). Ordering accessors: `qualityOf` (default 0.5), `weightOf` (defaults to quality), `costRank` (input + output per-million), `latencyOf` (default 0).

## 5. The compatibility matrix (`./codec`)

The only module that knows each provider's wire format.

- `encodeRequest(shape, request, model)` produces the provider request body. OpenAI and OpenAI-compatible share an encoder; Anthropic separates the system prompt and emits content blocks; Gemini emits `contents`, `systemInstruction`, and `generationConfig` (the model name goes in the URL, not the body). Tool definitions and `toolChoice` map per shape.
- `decodeResponse(shape, body)` returns a normalized `ChatResponse`, mapping each provider's finish reason and usage fields, and lifting tool calls into the normalized `ToolCall` shape.
- `decodeStream(shape, chunks)` normalizes raw provider chunk objects into `AsyncIterable<StreamEvent>`, prefixed by a `start` event. `collectStream` reduces an event stream back into a `ChatResponse`.
- `encodeResponse` and `streamChunksOf` run the codec in reverse, synthesizing a shape-correct body. They power `createEchoDispatch(options)`, a deterministic offline `Dispatch` with optional `failOn` (to exercise failover) and a custom `answer`.

## 6. Strategies (`./strategy`)

`createStrategy(kind)` returns a `Strategy` with `order(models)`. The seven kinds are listed in `STRATEGY_KINDS`. All are pure orderings except `round-robin`, which carries a cursor so successive calls rotate the starting model; that is why the transport holds a strategy instance. `orderCandidates(kind, models)` orders once with a fresh strategy.

## 7. Circuit breakers (`./breaker`)

`CircuitBreaker({ failureThreshold = 3, cooldownMs = 30000 })` is a closed, open, half-open state machine over an injected millisecond clock. `stateAt(now)` reports the state (an open breaker reads as half-open once the cooldown elapses); `allow(now)` is false only while fully open; `onFailure(now)` trips a closed breaker at the threshold and re-opens a half-open one; `onSuccess()` closes and resets. `BreakerRegistry` creates one breaker per model id lazily and snapshots them all.

## 8. Budget (`./budget`)

`estimateTokens` and `estimateRequestTokens` apply a coarse characters-per-token heuristic; `costOf` prices a `TokenUsage` against a `CostProfile`; `forecastUsd(request, model)` is the convenience. `BudgetTracker(ceilingUsd?)` is a running USD ledger: `canAfford`, `assertCanAfford` (raises `BUDGET_EXCEEDED`), `charge`, `remainingUsd`, `reset`. The same primitive scopes per request, per task, or per day.

## 9. The router (`./transport`)

`new Caduceus({ dispatch, providers?, models?, strategy?, breaker?, clock?, budgetUsd?, estimate? })`.

- `plan(request, options?)` returns the strategy ordering and the per-candidate USD forecast, with no dispatch.
- `complete(request, options?)` resolves the candidate models, orders them by strategy, and tries them in order: it records `skipped-open` for a model whose breaker is open, `skipped-budget` for one whose forecast would breach the ceiling, `failure` (and trips the breaker) for a dispatch error or an HTTP status ≥ 400, and `success` for the first that answers. It returns a `RouteResult` with the answer, the winning `ModelRef`, every `RouteAttempt`, and the total USD spent. If every candidate is skipped for budget it raises `BUDGET_EXCEEDED`; otherwise an exhausted route raises `NO_ROUTE`.
- `stream(request, options?)` runs the same routing and returns a `StreamRouteResult` whose `stream` is the normalized event iterable from the first model that connects.
- `breakerSnapshot()`, `resetBreakers()`, `registerProvider`, `registerModel`, `providers()`, `models()`.

On a rate-limit (HTTP 429, or a thrown `RATE_LIMITED`), the router retries the same model up to `retry.maxRetries` (default 2), waiting the provider's `Retry-After` when present or an exponential backoff from `retry.baseDelayMs` (both capped at `retry.maxDelayMs`), recording the `retries` and `waitedMs` on the attempt before it fails over. The wait is an injectable `WaitFn` (`@takk/caduceus`: `resolveRetry`, `backoffDelay`, `isRateLimitStatus`, `defaultWait`), so the policy is deterministic and node-free.

`RouteOptions` = `{ request?, strategy?, models?, budgetUsd?, retry?, signal? }`. `CaduceusOptions` additionally takes `retry?` and `wait?`.

## 10. The auditable trace (`./trace`)

A `RouteResult` (and a `StreamRouteResult`) satisfies `TraceLike`. `provenanceOf` returns the model that answered; `traceJson` is the serializable view; `renderTraceDot` and `renderTraceMermaid` render the transport graph with the winner highlighted; `sealTrace` is a SHA-256 digest over the canonical trace and `verifyTraceSeal` checks it. The seal is an integrity seal, not a digital signature.

## 11. Adapters (`./adapter`)

`dispatchFromVercel` and `dispatchFromOpenAIChat` wrap a Vercel AI SDK generate function or an OpenAI-style chat function as a `Dispatch`. `respondWith` and `streamWith` let a custom dispatch return a normalized response. `withKeyRotation(makeDispatch, keys)` wraps a per-key dispatch factory so each retry presents a fresh key, the @takk/keymesh seam for key rotation and rate-limit recovery without a hard dependency. `agentClientFromCaduceus(transport, options?)` returns an object implementing the @takk/coryphaeus `AgentClient` contract structurally. `createTransportTool(transport)` exposes routing as a framework-agnostic tool named `caduceus_route`, with `describeRouteTool` (JSON Schema) and `parseRouteToolInput` (defensive parsing); the pool is fixed by the host, never the caller.

## 12. The Node entry (`./node`)

`createFetchDispatch({ fetch?, auth?, headers?, pathFor? })` is the real transport: it builds the chat-completions, messages, or generateContent URL for the call's shape, sends the codec-encoded body, and for a streaming call parses Server-Sent Events into the chunk objects the codec decodes; on a 429 it surfaces the parsed `Retry-After` header as `retryAfterMs`. The disk loaders (`loadProviders`, `loadModels`, `loadRequest`, `loadTrace`, `readJsonFile`) validate JSON through the same constructors the library uses.

## 13. CLI

The `caduceus` binary: `providers`, `plan`, `route` (requires `--mock`), and `trace`. Exit codes: `0` ok, `2` usage or input error, `21` no route, `30` budget exceeded.

## 14. Errors

`CaduceusError` with a machine-readable `code`: `INVALID_CONFIG`, `INVALID_PROVIDER`, `INVALID_MODEL`, `INVALID_REQUEST`, `INVALID_STRATEGY`, `INVALID_SHAPE`, `BUDGET_EXCEEDED`, `NO_ROUTE`, `DISPATCH_FAILED`, `RATE_LIMITED`, `INVALID_STATE`, `INVALID_SNAPSHOT`, `NUMERIC`. `invariant(condition, code, message)` is the single assertion helper.

## 15. Test surface

159 tests across 13 suites under Vitest 4, on Node 20, 22, and 24. Coverage above the 80/80/80/80 thresholds. The codec is exercised by round-tripping every shape (request encode, response decode, stream normalize, and the reverse). The benchmark (`benchmarks/transport-benchmark.mjs`) measures failover and breaker mechanisms over a controlled failure model; its numbers are the only performance claims, and they come from real runs.

## 16. Non-goals for 1.0

A learned, quality-measured router; bundled provider SDKs; a hosted gateway; a runnable MCP server binary; multimodal content parts; and signed, timestamped trace seals. Each is planned behind a stable seam for a later release.
