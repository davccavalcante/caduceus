// The public surface of Caduceus. This barrel re-exports the transport core: the Caduceus router, the provider and
// model registry, the codec that normalizes OpenAI, Anthropic, and Gemini, the seven strategies, the circuit
// breakers, the USD budget, the auditable route trace, and the adoption adapters. It is node-free, so it imports
// unchanged on the edge and in the browser. The only entry that touches a Node built-in is `@takk/caduceus/node`,
// which also bundles the real fetch dispatch; the disk-free mirror is `./edge`.

export * from "./adapter/index.js";
export * from "./breaker/index.js";
export * from "./budget/index.js";
export * from "./canonical.js";
export * from "./codec/index.js";
export * from "./errors.js";
export * from "./provider/index.js";
export * from "./retry/index.js";
export * from "./strategy/index.js";
export * from "./trace/index.js";
export * from "./transport/index.js";
export * from "./types.js";
