// The router, the facade most callers use. It resolves the candidate models for a request, orders them with the
// chosen strategy, then tries them in order: it skips a model whose circuit breaker is open, skips a model whose
// forecast would breach the USD ceiling, and on a failed call records the breaker failure and fails over to the
// next candidate. Every attempt is recorded, so the result carries which model answered and the full path. The
// core never speaks HTTP; it hands an encoded call to the injected Dispatch, which keeps it node-free and
// testable offline. The same routing drives non-streaming `complete` and streaming `stream`.

import type { BreakerConfig, BreakerSnapshot } from "../breaker/index.js";
import { BreakerRegistry } from "../breaker/index.js";
import { BudgetTracker, costOf, type EstimateOptions, forecastUsd } from "../budget/index.js";
import { collectStream, decodeResponse, decodeStream, encodeRequest } from "../codec/index.js";
import { CaduceusError, invariant } from "../errors.js";
import { ProviderRegistry } from "../provider/index.js";
import {
  backoffDelay,
  defaultWait,
  isRateLimitStatus,
  type ResolvedRetry,
  type RetryConfig,
  resolveRetry,
  type WaitFn,
} from "../retry/index.js";
import { createStrategy, type Strategy } from "../strategy/index.js";
import type {
  ChatRequest,
  Dispatch,
  DispatchResult,
  ModelDescriptor,
  ModelId,
  ProviderCall,
  ProviderDescriptor,
  RequestId,
  RouteAttempt,
  RouteCandidate,
  RoutePlan,
  RouteResult,
  StrategyKind,
  StreamRouteResult,
} from "../types.js";

/** A millisecond clock, injected so latency measurement and breaker timing are deterministic in tests. */
export interface Clock {
  now(): number;
}

const SYSTEM_CLOCK: Clock = { now: () => Date.now() };
const DEFAULT_STRATEGY: StrategyKind = "cost-then-quality";

/** Construction options for a {@link Caduceus} transport. */
export interface CaduceusOptions {
  /** The injected transport; the core never speaks HTTP. Use the Node fetch dispatch or an offline echo. */
  readonly dispatch: Dispatch;
  readonly providers?: readonly ProviderDescriptor[];
  readonly models?: readonly ModelDescriptor[];
  /** The default routing strategy. Default "cost-then-quality". */
  readonly strategy?: StrategyKind;
  /** The default circuit-breaker tuning applied to every model. */
  readonly breaker?: BreakerConfig;
  /** The clock used for latency and breaker timing. Default the system clock. */
  readonly clock?: Clock;
  /** A default hard per-request USD ceiling. */
  readonly budgetUsd?: number;
  /** Token-estimation tuning for forecasts. */
  readonly estimate?: EstimateOptions;
  /** Same-model retry-on-429 tuning (Retry-After plus exponential backoff). Default 2 retries. */
  readonly retry?: RetryConfig;
  /** The delay function used between retries. Default a setTimeout wait; injectable for deterministic tests. */
  readonly wait?: WaitFn;
}

/** Per-route overrides. */
export interface RouteOptions {
  /** An explicit request id; one is minted from an internal counter when omitted. */
  readonly request?: string;
  /** Override the routing strategy for this request. */
  readonly strategy?: StrategyKind;
  /** Restrict the candidate set to these model ids, in addition to the strategy ordering. */
  readonly models?: readonly ModelId[];
  /** Override the hard per-request USD ceiling for this request. */
  readonly budgetUsd?: number;
  /** Override the rate-limit retry tuning for this request. */
  readonly retry?: RetryConfig;
  readonly signal?: AbortSignal;
}

/** The outcome of dispatching a call with same-model rate-limit retries. */
interface DispatchAttempt {
  readonly result: DispatchResult;
  readonly retries: number;
  readonly waitedMs: number;
  readonly latencyMs: number;
}

interface ResolvedRoute {
  readonly requestId: RequestId;
  readonly strategy: StrategyKind;
  readonly ordered: readonly ModelDescriptor[];
  readonly tracker: BudgetTracker;
}

/** The open, local-first, provider-agnostic transport: route a request across heterogeneous providers. */
export class Caduceus {
  private readonly registry: ProviderRegistry;
  private readonly dispatch: Dispatch;
  private readonly breakers: BreakerRegistry;
  private readonly clock: Clock;
  private readonly defaultStrategy: Strategy;
  private readonly defaultStrategyKind: StrategyKind;
  private readonly defaultBudgetUsd: number | undefined;
  private readonly estimate: EstimateOptions;
  private readonly retry: ResolvedRetry;
  private readonly wait: WaitFn;
  private sequence = 0;

  constructor(options: CaduceusOptions) {
    invariant(typeof options.dispatch === "function", "INVALID_CONFIG", "a dispatch function is required");
    this.registry = new ProviderRegistry(options.providers ?? [], options.models ?? []);
    this.dispatch = options.dispatch;
    this.breakers = new BreakerRegistry(options.breaker ?? {});
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.defaultStrategyKind = options.strategy ?? DEFAULT_STRATEGY;
    this.defaultStrategy = createStrategy(this.defaultStrategyKind);
    this.defaultBudgetUsd = options.budgetUsd;
    this.estimate = options.estimate ?? {};
    this.retry = resolveRetry(options.retry);
    this.wait = options.wait ?? defaultWait;
  }

  /** Register a provider. */
  registerProvider(provider: ProviderDescriptor): this {
    this.registry.registerProvider(provider);
    return this;
  }

  /** Register a model, requiring its provider to exist. */
  registerModel(model: ModelDescriptor): this {
    this.registry.registerModel(model);
    return this;
  }

  /** All registered providers. */
  providers(): readonly ProviderDescriptor[] {
    return this.registry.providers();
  }

  /** All registered models. */
  models(): readonly ModelDescriptor[] {
    return this.registry.models();
  }

  /** The circuit breaker state of every model that has been routed, at the current time. */
  breakerSnapshot(): Record<string, BreakerSnapshot> {
    return this.breakers.snapshot(this.clock.now());
  }

  /** Reset every circuit breaker to closed. */
  resetBreakers(): void {
    this.breakers.reset();
  }

  private candidateModels(options: RouteOptions): readonly ModelDescriptor[] {
    if (options.models !== undefined) {
      invariant(options.models.length > 0, "INVALID_REQUEST", "the models override must be non-empty");
      return options.models.map((id) => this.registry.model(id));
    }
    const all = this.registry.models();
    invariant(all.length > 0, "NO_ROUTE", "no models are registered to route to");
    return all;
  }

  private resolve(request: ChatRequest, options: RouteOptions): ResolvedRoute {
    invariant(request.messages.length > 0, "INVALID_REQUEST", "a request must have at least one message");
    const candidates = this.candidateModels(options);
    const strategyKind = options.strategy ?? this.defaultStrategyKind;
    const strategy =
      options.strategy !== undefined && options.strategy !== this.defaultStrategyKind
        ? createStrategy(options.strategy)
        : this.defaultStrategy;
    const ordered = strategy.order(candidates);
    const ceiling = options.budgetUsd ?? this.defaultBudgetUsd;
    const requestId = (options.request ?? `req_${++this.sequence}`) as RequestId;
    return { requestId, strategy: strategyKind, ordered, tracker: new BudgetTracker(ceiling) };
  }

  private buildCall(
    request: ChatRequest,
    model: ModelDescriptor,
    stream: boolean,
    signal: AbortSignal | undefined,
  ): ProviderCall {
    const provider = this.registry.providerOf(model);
    const shape = provider.shape;
    const body = encodeRequest(shape, request, model);
    const call: ProviderCall = {
      provider,
      model,
      shape,
      stream,
      body,
      request,
      ...(provider.baseUrl !== undefined ? { url: provider.baseUrl } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    return call;
  }

  /**
   * Dispatch one call, retrying the same model on a rate-limit (HTTP 429 or a thrown RATE_LIMITED) up to the
   * policy's `maxRetries`, honoring Retry-After or an exponential backoff between tries. Each retry re-invokes the
   * dispatch, which gives a key-rotating dispatch the chance to present a fresh key before the router fails over.
   * A non-rate-limit dispatch error propagates immediately; an exhausted rate-limit becomes a typed RATE_LIMITED.
   */
  private async dispatchWithRetry(
    call: ProviderCall,
    retry: ResolvedRetry,
    signal: AbortSignal | undefined,
  ): Promise<DispatchAttempt> {
    let retries = 0;
    let waitedMs = 0;
    for (;;) {
      const started = this.clock.now();
      let result: DispatchResult;
      try {
        result = await this.dispatch(call);
      } catch (error) {
        if (error instanceof CaduceusError && error.code === "RATE_LIMITED" && retries < retry.maxRetries) {
          const delay = backoffDelay(retries, undefined, retry);
          await this.wait(delay, signal);
          waitedMs += delay;
          retries += 1;
          continue;
        }
        throw error;
      }
      const latencyMs = this.clock.now() - started;
      if (isRateLimitStatus(result.status)) {
        if (retries < retry.maxRetries) {
          const delay = backoffDelay(retries, result.retryAfterMs, retry);
          await this.wait(delay, signal);
          waitedMs += delay;
          retries += 1;
          continue;
        }
        throw new CaduceusError(
          "RATE_LIMITED",
          `rate limited (429) after ${retries} ${retries === 1 ? "retry" : "retries"}`,
        );
      }
      return { result, retries, waitedMs, latencyMs };
    }
  }

  private terminalError(attempts: readonly RouteAttempt[]): CaduceusError {
    if (attempts.length === 0) {
      return new CaduceusError("NO_ROUTE", "no candidate models were available to route to");
    }
    if (attempts.every((attempt) => attempt.outcome === "skipped-budget")) {
      return new CaduceusError("BUDGET_EXCEEDED", "every candidate's forecast would breach the USD ceiling");
    }
    const tried = attempts.map((attempt) => `${attempt.model}:${attempt.outcome}`).join(", ");
    return new CaduceusError(
      "NO_ROUTE",
      `all ${attempts.length} candidate(s) failed or were skipped (${tried})`,
    );
  }

  /** Forecast the strategy ordering and per-candidate cost without dispatching any call. */
  plan(request: ChatRequest, options: RouteOptions = {}): RoutePlan {
    const { strategy, ordered } = this.resolve(request, options);
    const candidates: RouteCandidate[] = ordered.map((model) => ({
      model: model.id,
      provider: model.provider,
      shape: this.registry.shapeOf(model),
      estimatedCostUsd: forecastUsd(request, model, this.estimate),
    }));
    return {
      strategy,
      candidates,
      estimatedCostUsd: candidates[0]?.estimatedCostUsd ?? 0,
    };
  }

  /** Route a request and return the answer, the winning model, and the full attempt trace. */
  async complete(request: ChatRequest, options: RouteOptions = {}): Promise<RouteResult> {
    const { requestId, strategy, ordered, tracker } = this.resolve(request, options);
    const retry = options.retry !== undefined ? resolveRetry(options.retry) : this.retry;
    const attempts: RouteAttempt[] = [];

    for (const model of ordered) {
      const shape = this.registry.shapeOf(model);
      const now = this.clock.now();
      const breaker = this.breakers.get(model.id);
      const breakerState = breaker.stateAt(now);

      if (!breaker.allow(now)) {
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "skipped-open",
          breakerState,
        });
        continue;
      }

      const forecast = forecastUsd(request, model, this.estimate);
      if (!tracker.canAfford(forecast)) {
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "skipped-budget",
          breakerState,
          costUsd: forecast,
        });
        continue;
      }

      try {
        const { result, retries, waitedMs, latencyMs } = await this.dispatchWithRetry(
          this.buildCall(request, model, false, options.signal),
          retry,
          options.signal,
        );
        invariant(result.status < 400, "DISPATCH_FAILED", `provider returned status ${result.status}`);
        const response =
          result.kind === "json"
            ? decodeResponse(shape, result.body)
            : await collectStream(decodeStream(shape, result.chunks));
        const costUsd = costOf(response.usage, model.cost);
        tracker.charge(costUsd);
        breaker.onSuccess();
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "success",
          breakerState,
          latencyMs,
          costUsd,
          ...(retries > 0 ? { retries, waitedMs } : {}),
        });
        return {
          request: requestId,
          strategy,
          response,
          winner: { model: model.id, provider: model.provider },
          attempts,
          totalCostUsd: tracker.spentUsd,
        };
      } catch (error) {
        this.breakers.get(model.id).onFailure(this.clock.now());
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "failure",
          breakerState,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    throw this.terminalError(attempts);
  }

  /** Route a request for streaming and return a normalized event stream from the first model that connects. */
  async stream(request: ChatRequest, options: RouteOptions = {}): Promise<StreamRouteResult> {
    const { requestId, strategy, ordered, tracker } = this.resolve(request, options);
    const retry = options.retry !== undefined ? resolveRetry(options.retry) : this.retry;
    const attempts: RouteAttempt[] = [];

    for (const model of ordered) {
      const shape = this.registry.shapeOf(model);
      const now = this.clock.now();
      const breaker = this.breakers.get(model.id);
      const breakerState = breaker.stateAt(now);

      if (!breaker.allow(now)) {
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "skipped-open",
          breakerState,
        });
        continue;
      }

      const forecast = forecastUsd(request, model, this.estimate);
      if (!tracker.canAfford(forecast)) {
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "skipped-budget",
          breakerState,
          costUsd: forecast,
        });
        continue;
      }

      try {
        const { result, retries, waitedMs, latencyMs } = await this.dispatchWithRetry(
          this.buildCall(request, model, true, options.signal),
          retry,
          options.signal,
        );
        invariant(result.status < 400, "DISPATCH_FAILED", `provider returned status ${result.status}`);
        invariant(result.kind === "stream", "DISPATCH_FAILED", "streaming route expected a stream result");
        breaker.onSuccess();
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "success",
          breakerState,
          latencyMs,
          costUsd: forecast,
          ...(retries > 0 ? { retries, waitedMs } : {}),
        });
        return {
          request: requestId,
          strategy,
          winner: { model: model.id, provider: model.provider },
          attempts,
          stream: decodeStream(shape, result.chunks),
        };
      } catch (error) {
        this.breakers.get(model.id).onFailure(this.clock.now());
        attempts.push({
          model: model.id,
          provider: model.provider,
          shape,
          outcome: "failure",
          breakerState,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    throw this.terminalError(attempts);
  }
}
