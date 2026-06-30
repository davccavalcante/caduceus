// Cost control. Routing across heterogeneous providers makes unpredictable cost a real risk, so Caduceus prices
// every call in USD before it is dispatched. This module owns the token-and-dollar arithmetic: it estimates
// tokens from a request, prices a call against a per-model cost profile, and enforces a hard USD ceiling with a
// typed BUDGET_EXCEEDED failure before a call that would breach it is ever dispatched. The same BudgetTracker
// primitive is applied per request, per task, or per day by scoping its lifetime.

import { CaduceusError, invariant } from "../errors.js";
import type { ChatRequest, CostProfile, ModelDescriptor, TokenUsage } from "../types.js";

/** A zero-cost profile, the price of a model that declares no cost model. */
export const ZERO_COST: CostProfile = { inputPerMTok: 0, outputPerMTok: 0, cachedPerMTok: 0 };

/** Options for token estimation: the average characters per token and an assumed output size. */
export interface EstimateOptions {
  /** Average characters per token used to estimate input length. Default 4. */
  readonly charsPerToken?: number;
  /** Output tokens to assume when forecasting a call whose output is not yet known. Default 512. */
  readonly expectedOutputTokens?: number;
}

const DEFAULT_CHARS_PER_TOKEN = 4;
const DEFAULT_EXPECTED_OUTPUT_TOKENS = 512;

/** Estimate a token split from input text and an assumed output size. A coarse chars-per-token heuristic. */
export function estimateTokens(input: string, options: EstimateOptions = {}): TokenUsage {
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  invariant(charsPerToken > 0, "INVALID_CONFIG", "charsPerToken must be positive");
  const expectedOutput = options.expectedOutputTokens ?? DEFAULT_EXPECTED_OUTPUT_TOKENS;
  invariant(expectedOutput >= 0, "INVALID_CONFIG", "expectedOutputTokens must be non-negative");
  return {
    inputTokens: Math.ceil(input.length / charsPerToken),
    outputTokens: expectedOutput,
    cachedTokens: 0,
  };
}

function serializeToolsForEstimate(request: ChatRequest): string {
  if (request.tools === undefined || request.tools.length === 0) {
    return "";
  }
  return request.tools
    .map((tool) => tool.name + (tool.description ?? "") + JSON.stringify(tool.parameters ?? {}))
    .join("");
}

/** Estimate the token split a request will consume, summing message content and any tool definitions. */
export function estimateRequestTokens(request: ChatRequest, options: EstimateOptions = {}): TokenUsage {
  const text =
    request.messages.map((message) => message.content).join("\n") + serializeToolsForEstimate(request);
  const expectedOutput = request.maxOutputTokens ?? options.expectedOutputTokens;
  const estimate = estimateTokens(text, {
    ...(options.charsPerToken !== undefined ? { charsPerToken: options.charsPerToken } : {}),
    ...(expectedOutput !== undefined ? { expectedOutputTokens: expectedOutput } : {}),
  });
  return estimate;
}

/** Price a token split against a cost profile, returning the USD cost. */
export function costOf(tokens: TokenUsage, profile: CostProfile = ZERO_COST): number {
  const cachedRate = profile.cachedPerMTok ?? profile.inputPerMTok;
  const cost =
    (tokens.inputTokens / 1_000_000) * profile.inputPerMTok +
    (tokens.outputTokens / 1_000_000) * profile.outputPerMTok +
    (tokens.cachedTokens / 1_000_000) * cachedRate;
  invariant(Number.isFinite(cost), "NUMERIC", "computed cost is not finite");
  return cost;
}

/** Forecast the USD cost of routing a request to a model, before any call is made. */
export function forecastUsd(
  request: ChatRequest,
  model: ModelDescriptor,
  options: EstimateOptions = {},
): number {
  return costOf(estimateRequestTokens(request, options), model.cost);
}

/**
 * A running USD ledger with an optional hard ceiling. The router forecasts the next call before dispatching it:
 * if committing that forecast would breach the ceiling, {@link assertCanAfford} throws a typed BUDGET_EXCEEDED
 * error and the call is never made. Actual spend is recorded with {@link charge} after a call. The same primitive
 * is a per-request ceiling, a per-task ceiling, or a per-day ceiling depending on how long the tracker lives.
 */
export class BudgetTracker {
  private spent = 0;
  readonly ceilingUsd: number | undefined;

  constructor(ceilingUsd?: number) {
    if (ceilingUsd !== undefined) {
      invariant(
        Number.isFinite(ceilingUsd) && ceilingUsd >= 0,
        "INVALID_CONFIG",
        "budget ceiling must be a non-negative finite number",
      );
    }
    this.ceilingUsd = ceilingUsd;
  }

  /** Total USD recorded so far. */
  get spentUsd(): number {
    return this.spent;
  }

  /** USD left under the ceiling, or undefined when there is no ceiling. */
  remainingUsd(): number | undefined {
    return this.ceilingUsd === undefined ? undefined : this.ceilingUsd - this.spent;
  }

  /** Whether an additional cost would stay within the ceiling. Always true when there is no ceiling. */
  canAfford(costUsd: number): boolean {
    return this.ceilingUsd === undefined || this.spent + costUsd <= this.ceilingUsd + 1e-12;
  }

  /** Throw BUDGET_EXCEEDED unless an additional cost would stay within the ceiling. */
  assertCanAfford(costUsd: number): void {
    if (!this.canAfford(costUsd)) {
      const ceiling = this.ceilingUsd as number;
      throw new CaduceusError(
        "BUDGET_EXCEEDED",
        `next call forecast at ${costUsd.toFixed(6)} USD would breach the ${ceiling.toFixed(
          6,
        )} USD ceiling with ${this.spent.toFixed(6)} USD already spent`,
      );
    }
  }

  /** Record actual spend. */
  charge(costUsd: number): void {
    invariant(Number.isFinite(costUsd) && costUsd >= 0, "NUMERIC", "charge must be a non-negative number");
    this.spent += costUsd;
  }

  /** Reset the ledger to zero spend, keeping the ceiling. */
  reset(): void {
    this.spent = 0;
  }
}
