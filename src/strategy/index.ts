// The seven routing strategies, the configurable opposite of a black-box gateway. A strategy orders the candidate
// models for a request; the router then tries them in that order, skipping open circuit breakers and failing over
// on error. Each strategy is a pure ordering except round-robin, which carries a counter so successive requests
// start at different models, which is why a strategy is an object the transport holds rather than a bare function.

import { costRank, latencyOf, qualityOf, weightOf } from "../provider/index.js";
import type { ModelDescriptor, StrategyKind } from "../types.js";

/** The seven strategy kinds, in canonical order. */
export const STRATEGY_KINDS: readonly StrategyKind[] = [
  "cost-then-quality",
  "cost-first",
  "quality-first",
  "latency-first",
  "weighted",
  "round-robin",
  "sequential-cascade",
];

/** Whether a value names one of the seven strategies. */
export function isStrategyKind(value: unknown): value is StrategyKind {
  return typeof value === "string" && (STRATEGY_KINDS as readonly string[]).includes(value);
}

/** A strategy: a stable ordering of candidate models for a request. */
export interface Strategy {
  readonly kind: StrategyKind;
  order(models: readonly ModelDescriptor[]): ModelDescriptor[];
}

interface Decorated {
  readonly model: ModelDescriptor;
  readonly index: number;
}

function decorate(models: readonly ModelDescriptor[]): Decorated[] {
  return models.map((model, index) => ({ model, index }));
}

function sortBy(
  models: readonly ModelDescriptor[],
  compare: (a: ModelDescriptor, b: ModelDescriptor) => number,
): ModelDescriptor[] {
  return decorate(models)
    .sort((a, b) => {
      const primary = compare(a.model, b.model);
      return primary !== 0 ? primary : a.index - b.index;
    })
    .map((entry) => entry.model);
}

class StaticStrategy implements Strategy {
  constructor(
    readonly kind: StrategyKind,
    private readonly compare: (a: ModelDescriptor, b: ModelDescriptor) => number,
  ) {}

  order(models: readonly ModelDescriptor[]): ModelDescriptor[] {
    return sortBy(models, this.compare);
  }
}

class RoundRobinStrategy implements Strategy {
  readonly kind: StrategyKind = "round-robin";
  private cursor = 0;

  order(models: readonly ModelDescriptor[]): ModelDescriptor[] {
    if (models.length === 0) {
      return [];
    }
    const offset = this.cursor % models.length;
    this.cursor = (this.cursor + 1) % models.length;
    return [...models.slice(offset), ...models.slice(0, offset)];
  }
}

/** Create a fresh strategy instance for a kind. Round-robin gets its own private cursor. */
export function createStrategy(kind: StrategyKind): Strategy {
  switch (kind) {
    case "cost-then-quality":
      return new StaticStrategy(kind, (a, b) => costRank(a) - costRank(b) || qualityOf(b) - qualityOf(a));
    case "cost-first":
      return new StaticStrategy(kind, (a, b) => costRank(a) - costRank(b));
    case "quality-first":
      return new StaticStrategy(kind, (a, b) => qualityOf(b) - qualityOf(a) || costRank(a) - costRank(b));
    case "latency-first":
      return new StaticStrategy(kind, (a, b) => latencyOf(a) - latencyOf(b) || costRank(a) - costRank(b));
    case "weighted":
      return new StaticStrategy(kind, (a, b) => weightOf(b) - weightOf(a) || qualityOf(b) - qualityOf(a));
    case "sequential-cascade":
      return new StaticStrategy(kind, (a, b) => costRank(a) - costRank(b) || qualityOf(a) - qualityOf(b));
    case "round-robin":
      return new RoundRobinStrategy();
    default:
      throw new Error(`unknown strategy ${String(kind)}`);
  }
}

/** Order candidates once with a fresh strategy of the given kind. */
export function orderCandidates(kind: StrategyKind, models: readonly ModelDescriptor[]): ModelDescriptor[] {
  return createStrategy(kind).order(models);
}
