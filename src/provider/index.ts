// The provider and model pool. A provider is an endpoint family with one wire shape; a model is a routing
// candidate offered by a provider, treated as a black box, carrying the cost, quality, and latency metadata the
// strategies sort on. Caduceus never speaks a provider API here; it holds descriptors and a registry, mints the
// branded identifiers used across traces, and resolves a model to its provider and shape for the router.

import { CaduceusError, invariant } from "../errors.js";
import type {
  CostProfile,
  ModelDescriptor,
  ModelId,
  ProviderDescriptor,
  ProviderId,
  ProviderShape,
} from "../types.js";

const SHAPES: readonly ProviderShape[] = ["openai", "anthropic", "gemini", "openai-compatible"];

/** Whether a value is one of the four supported provider shapes. */
export function isProviderShape(value: unknown): value is ProviderShape {
  return typeof value === "string" && (SHAPES as readonly string[]).includes(value);
}

/** Brand a string as a {@link ProviderId}. */
export function providerId(value: string): ProviderId {
  invariant(value.length > 0, "INVALID_PROVIDER", "provider id must be a non-empty string");
  return value as ProviderId;
}

/** Brand a string as a {@link ModelId}. */
export function modelId(value: string): ModelId {
  invariant(value.length > 0, "INVALID_MODEL", "model id must be a non-empty string");
  return value as ModelId;
}

/** Validate and freeze a provider descriptor, branding its id. */
export function defineProvider(input: {
  id: string;
  shape: ProviderShape;
  baseUrl?: string;
  label?: string;
}): ProviderDescriptor {
  invariant(isProviderShape(input.shape), "INVALID_SHAPE", `unknown provider shape ${String(input.shape)}`);
  const descriptor: ProviderDescriptor = {
    id: providerId(input.id),
    shape: input.shape,
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
  };
  return Object.freeze(descriptor);
}

function validateCost(cost: CostProfile): void {
  invariant(
    Number.isFinite(cost.inputPerMTok) && cost.inputPerMTok >= 0,
    "INVALID_MODEL",
    "cost.inputPerMTok must be non-negative",
  );
  invariant(
    Number.isFinite(cost.outputPerMTok) && cost.outputPerMTok >= 0,
    "INVALID_MODEL",
    "cost.outputPerMTok must be non-negative",
  );
  invariant(
    cost.cachedPerMTok === undefined || (Number.isFinite(cost.cachedPerMTok) && cost.cachedPerMTok >= 0),
    "INVALID_MODEL",
    "cost.cachedPerMTok must be non-negative",
  );
}

/** Validate and freeze a model descriptor, branding its ids. */
export function defineModel(input: {
  id: string;
  provider: string;
  model: string;
  cost: CostProfile;
  quality?: number;
  latencyHint?: number;
  weight?: number;
  contextWindow?: number;
}): ModelDescriptor {
  invariant(input.model.length > 0, "INVALID_MODEL", "model name must be a non-empty string");
  validateCost(input.cost);
  if (input.quality !== undefined) {
    invariant(
      Number.isFinite(input.quality) && input.quality > 0 && input.quality <= 1,
      "INVALID_MODEL",
      "model quality must be in (0, 1]",
    );
  }
  if (input.weight !== undefined) {
    invariant(
      Number.isFinite(input.weight) && input.weight >= 0,
      "INVALID_MODEL",
      "model weight must be non-negative",
    );
  }
  if (input.latencyHint !== undefined) {
    invariant(
      Number.isFinite(input.latencyHint) && input.latencyHint >= 0,
      "INVALID_MODEL",
      "model latencyHint must be non-negative",
    );
  }
  if (input.contextWindow !== undefined) {
    invariant(
      Number.isInteger(input.contextWindow) && input.contextWindow > 0,
      "INVALID_MODEL",
      "model contextWindow must be a positive integer",
    );
  }
  const descriptor: ModelDescriptor = {
    id: modelId(input.id),
    provider: providerId(input.provider),
    model: input.model,
    cost: { ...input.cost },
    ...(input.quality !== undefined ? { quality: input.quality } : {}),
    ...(input.latencyHint !== undefined ? { latencyHint: input.latencyHint } : {}),
    ...(input.weight !== undefined ? { weight: input.weight } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
  };
  return Object.freeze(descriptor);
}

/** The relative quality weight of a model, defaulting to 0.5 when undeclared. */
export function qualityOf(model: ModelDescriptor): number {
  return model.quality ?? 0.5;
}

/** The selection weight of a model for the weighted strategy, defaulting to its quality. */
export function weightOf(model: ModelDescriptor): number {
  return model.weight ?? qualityOf(model);
}

/** A scalar cost rank (input plus output per-million rate), used to order cheap-first strategies. */
export function costRank(model: ModelDescriptor): number {
  return model.cost.inputPerMTok + model.cost.outputPerMTok;
}

/** The relative latency hint of a model, defaulting to 0 when undeclared. */
export function latencyOf(model: ModelDescriptor): number {
  return model.latencyHint ?? 0;
}

/** A pool of providers and models. The router resolves each model to its provider and wire shape through it. */
export class ProviderRegistry {
  private readonly providersById = new Map<ProviderId, ProviderDescriptor>();
  private readonly modelsById = new Map<ModelId, ModelDescriptor>();

  constructor(providers: readonly ProviderDescriptor[] = [], models: readonly ModelDescriptor[] = []) {
    for (const provider of providers) {
      this.registerProvider(provider);
    }
    for (const model of models) {
      this.registerModel(model);
    }
  }

  /** Add or replace a provider. */
  registerProvider(provider: ProviderDescriptor): this {
    this.providersById.set(provider.id, provider);
    return this;
  }

  /** Add or replace a model, requiring its provider to be registered first. */
  registerModel(model: ModelDescriptor): this {
    invariant(
      this.providersById.has(model.provider),
      "INVALID_MODEL",
      `model ${model.id} references unregistered provider ${model.provider}`,
    );
    this.modelsById.set(model.id, model);
    return this;
  }

  /** Whether a provider is registered. */
  hasProvider(id: ProviderId): boolean {
    return this.providersById.has(id);
  }

  /** Whether a model is registered. */
  hasModel(id: ModelId): boolean {
    return this.modelsById.has(id);
  }

  /** Look up a provider, throwing INVALID_PROVIDER when absent. */
  provider(id: ProviderId): ProviderDescriptor {
    const provider = this.providersById.get(id);
    if (provider === undefined) {
      throw new CaduceusError("INVALID_PROVIDER", `no provider registered with id ${id}`);
    }
    return provider;
  }

  /** Look up a model, throwing INVALID_MODEL when absent. */
  model(id: ModelId): ModelDescriptor {
    const model = this.modelsById.get(id);
    if (model === undefined) {
      throw new CaduceusError("INVALID_MODEL", `no model registered with id ${id}`);
    }
    return model;
  }

  /** The provider that offers a model. */
  providerOf(model: ModelDescriptor): ProviderDescriptor {
    return this.provider(model.provider);
  }

  /** The wire shape a model speaks, read from its provider. */
  shapeOf(model: ModelDescriptor): ProviderShape {
    return this.providerOf(model).shape;
  }

  /** All registered providers, in insertion order. */
  providers(): readonly ProviderDescriptor[] {
    return [...this.providersById.values()];
  }

  /** All registered models, in insertion order. */
  models(): readonly ModelDescriptor[] {
    return [...this.modelsById.values()];
  }

  /** Number of registered models. */
  get size(): number {
    return this.modelsById.size;
  }
}
