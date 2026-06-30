// Distribution smoke test. Exercises the compiled ESM and CJS artifacts, several subpath exports, a real route
// with failover, a normalized stream, the auditable trace and its seal, the adapters, and the compiled CLI spawned
// as a single Node process (never the tsx wrapper, whose signal forwarding masks exit codes). Run after
// `pnpm run build`. Every check throws on failure so the script exits non-zero in CI.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function assert(condition, message) {
  if (!condition) {
    throw new Error(`smoke:dist assertion failed: ${message}`);
  }
}

// --- ESM imports from the built dist via the package self-reference (resolves through exports) ---
const { Caduceus, defineProvider, defineModel, createEchoDispatch } = await import("@takk/caduceus");
const { collectStream } = await import("@takk/caduceus/codec");
const { orderCandidates } = await import("@takk/caduceus/strategy");
const { CircuitBreaker } = await import("@takk/caduceus/breaker");
const { renderTraceDot, renderTraceMermaid, sealTrace, verifyTraceSeal, provenanceOf } = await import(
  "@takk/caduceus/trace"
);
const { createTransportTool, agentClientFromCaduceus, withKeyRotation } = await import(
  "@takk/caduceus/adapter"
);
const { backoffDelay, resolveRetry } = await import("@takk/caduceus");
const { createFetchDispatch } = await import("@takk/caduceus/node");
const edge = await import("@takk/caduceus/edge");

assert(typeof Caduceus === "function", "Caduceus is exported from the barrel");
assert(typeof CircuitBreaker === "function", "CircuitBreaker is exported from ./breaker");
assert(typeof renderTraceDot === "function", "renderTraceDot is exported from ./trace");
assert(typeof createFetchDispatch === "function", "createFetchDispatch is exported from ./node");
assert(typeof edge.Caduceus === "function", "edge barrel re-exports Caduceus");

// --- a small heterogeneous pool across three wire shapes, treated as black boxes ---
const providers = [
  defineProvider({ id: "openai", shape: "openai", baseUrl: "https://api.openai.com/v1" }),
  defineProvider({ id: "anthropic", shape: "anthropic" }),
  defineProvider({ id: "google", shape: "gemini" }),
];
const models = [
  defineModel({
    id: "gpt",
    provider: "openai",
    model: "gpt-5",
    cost: { inputPerMTok: 5, outputPerMTok: 15 },
    quality: 0.9,
  }),
  defineModel({
    id: "sonnet",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    cost: { inputPerMTok: 3, outputPerMTok: 15 },
    quality: 0.85,
  }),
  defineModel({
    id: "flash",
    provider: "google",
    model: "gemini-flash",
    cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 },
    quality: 0.6,
  }),
];

assert(orderCandidates("cost-first", models)[0].id === "flash", "cost-first orders the cheapest model first");

// --- route with failover: fail the two cheapest, win on the frontier model ---
const dispatch = createEchoDispatch({ failOn: ({ model }) => model.id === "flash" || model.id === "sonnet" });
const cad = new Caduceus({ dispatch, providers, models, strategy: "cost-first", clock: { now: () => 1000 } });

const request = { messages: [{ role: "user", content: "Name one routing strategy." }] };
const plan = cad.plan(request);
assert(plan.candidates.length === 3, "the plan lists every candidate");
assert(plan.estimatedCostUsd >= 0, "the plan forecasts a cost");

const result = await cad.complete(request);
assert(result.winner.model === "gpt", "the route failed over to the frontier model");
assert(result.attempts.length === 3, "all three attempts were recorded");
assert(result.attempts[0].outcome === "failure", "the cheapest model failed");
assert(result.response.text.includes("caduceus echo via gpt"), "the winner produced the answer");
assert(provenanceOf(result).model === "gpt", "provenance reads the winner");
assert(renderTraceDot(result).includes("digraph caduceus_route"), "the trace renders to DOT");
assert(renderTraceMermaid(result).startsWith("flowchart LR"), "the trace renders to Mermaid");

// --- the trace seals and verifies, and tampering breaks the seal ---
const seal = await sealTrace(result);
assert(await verifyTraceSeal(result, seal), "the sealed trace verifies");
assert(!(await verifyTraceSeal({ ...result, totalCostUsd: 9.99 }, seal)), "tampering breaks the seal");

// --- a normalized stream across a different wire shape ---
const streamCad = new Caduceus({
  dispatch: createEchoDispatch(),
  providers,
  models,
  strategy: "quality-first",
  clock: { now: () => 1000 },
});
const route = await streamCad.stream({ messages: [{ role: "user", content: "stream a short line" }] });
const collected = await collectStream(route.stream);
assert(collected.text.includes("stream a short line"), "the normalized stream reassembles the text");

// --- the routing tool runs the transport from raw input ---
const tool = createTransportTool(streamCad);
const toolResult = await tool.handler({
  messages: [{ role: "user", content: "route via the tool" }],
  strategy: "quality-first",
});
assert(toolResult.winner.model === "gpt", "the tool routes to the quality-first winner");

// --- the AgentClient bridge satisfies the orchestrator contract ---
const client = agentClientFromCaduceus(streamCad);
const invoked = await client.invoke({
  role: "worker",
  task: "Summarize the route.",
  system: "Be terse.",
  agent: { id: "a1" },
  priorContributions: [],
});
assert(typeof invoked.content === "string" && invoked.content.length > 0, "the AgentClient returns content");

// --- rate-limit recovery: the router retries the same model on 429, honoring Retry-After, before failover ---
assert(
  backoffDelay(0, undefined, resolveRetry({ baseDelayMs: 100 })) === 100,
  "backoff returns the base delay",
);
assert(backoffDelay(0, 42, resolveRetry()) === 42, "Retry-After wins over backoff");
const echo = createEchoDispatch();
let rateLimitCalls = 0;
const rateLimited = (call) =>
  rateLimitCalls++ < 2
    ? Promise.resolve({ kind: "json", status: 429, body: {}, retryAfterMs: 1 })
    : echo(call);
const retryCad = new Caduceus({
  dispatch: rateLimited,
  providers,
  models,
  strategy: "quality-first",
  clock: { now: () => 0 },
  wait: () => Promise.resolve(),
});
const retried = await retryCad.complete({ messages: [{ role: "user", content: "ping under a rate limit" }] });
assert(retried.attempts[0].retries === 2, "the rate-limited model was retried twice before succeeding");
assert(retried.winner.model === "gpt", "the route succeeded after the rate-limit retries");

// --- key rotation seam (the @takk/keymesh integration), a fresh key per call ---
const keysSeen = [];
const rotating = withKeyRotation(
  (key) => (call) => {
    keysSeen.push(key);
    return echo(call);
  },
  ["k1", "k2"],
);
const rotateCad = new Caduceus({ dispatch: rotating, providers, models, clock: { now: () => 0 } });
await rotateCad.complete({ messages: [{ role: "user", content: "rotate keys" }] });
assert(keysSeen[0] === "k1", "the key-rotation dispatch presented the first key");

// --- CJS require path ---
const cjs = require("@takk/caduceus");
assert(typeof cjs.Caduceus === "function", "CJS require exposes Caduceus");

// --- compiled CLI spawned as a single Node process ---
const help = execFileSync(process.execPath, ["dist/cli/index.js", "--help"], { encoding: "utf8" });
assert(help.includes("caduceus"), "CLI --help mentions the binary name");
const version = execFileSync(process.execPath, ["dist/cli/index.js", "--version"], {
  encoding: "utf8",
}).trim();
assert(version === "1.0.0", "CLI --version prints 1.0.0");

console.log("smoke:dist OK");
