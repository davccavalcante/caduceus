// Transport benchmark: a deterministic, offline demonstration of the two mechanisms Caduceus contributes, run
// through the built dist on a fixed seed. It is a mechanism demonstration, not an LLM quality claim. Regime one
// shows that failing over across independent providers lifts the success rate the way independent retries should.
// Regime two shows that a circuit breaker stops sending traffic to a provider that is down, cutting wasted calls.
// Run `pnpm build` first, then `node benchmarks/transport-benchmark.mjs`.

import { Caduceus, createEchoDispatch, defineModel, defineProvider } from "../dist/node/index.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATIC_CLOCK = { now: () => 0 };
const REQUEST = { messages: [{ role: "user", content: "benchmark request" }] };
const N = 4000;

const providers = [
  defineProvider({ id: "a", shape: "openai" }),
  defineProvider({ id: "b", shape: "anthropic" }),
  defineProvider({ id: "c", shape: "gemini" }),
];

function model(id, inputPerMTok) {
  return defineModel({ id, provider: id, model: `m-${id}`, cost: { inputPerMTok, outputPerMTok: inputPerMTok * 2 } });
}

// --- Regime 1: independent failures, single provider vs three-way failover ---
async function successRate(models, failureRate, seed) {
  const rng = mulberry32(seed);
  const dispatch = createEchoDispatch({ failOn: () => rng() < failureRate });
  // A breaker threshold above N keeps regime one about failover alone, not breaker skipping.
  const caduceus = new Caduceus({ dispatch, providers, models, clock: STATIC_CLOCK, breaker: { failureThreshold: N + 1 } });
  let ok = 0;
  for (let i = 0; i < N; i++) {
    try {
      await caduceus.complete(REQUEST);
      ok += 1;
    } catch {
      // a NO_ROUTE means every candidate failed for this request
    }
  }
  return ok / N;
}

const FAILURE_RATE = 0.4;
const single = await successRate([model("a", 1)], FAILURE_RATE, 1);
const failover = await successRate([model("a", 1), model("b", 1), model("c", 1)], FAILURE_RATE, 1);

// --- Regime 2: one provider fully down, breaker on vs off, counting dispatch calls ---
async function dispatchCalls(breaker) {
  let calls = 0;
  const inner = createEchoDispatch({ failOn: ({ model: m }) => m.id === "a" });
  const dispatch = (call) => {
    calls += 1;
    return inner(call);
  };
  const caduceus = new Caduceus({
    dispatch,
    providers,
    models: [model("a", 1), model("b", 2)],
    clock: STATIC_CLOCK,
    strategy: "cost-first",
    breaker,
  });
  for (let i = 0; i < N; i++) {
    try {
      await caduceus.complete(REQUEST);
    } catch {
      // ignore
    }
  }
  return calls;
}

const withoutBreaker = await dispatchCalls({ failureThreshold: N + 1 });
const withBreaker = await dispatchCalls({ failureThreshold: 5, cooldownMs: 10_000_000 });
const saved = ((withoutBreaker - withBreaker) / withoutBreaker) * 100;

console.log("Caduceus transport benchmark (deterministic, offline, mechanism demonstration)\n");
console.log(`Regime 1: independent ${(FAILURE_RATE * 100).toFixed(0)}% provider failure, ${N} requests`);
console.log(`  single provider success:  ${(single * 100).toFixed(1)}%`);
console.log(`  three-way failover success: ${(failover * 100).toFixed(1)}%`);
console.log(`  theoretical failover bound: ${((1 - FAILURE_RATE ** 3) * 100).toFixed(1)}% (1 - p^3)\n`);
console.log(`Regime 2: one provider fully down, ${N} requests`);
console.log(`  dispatch calls without breaker: ${withoutBreaker}`);
console.log(`  dispatch calls with breaker:    ${withBreaker}`);
console.log(`  wasted calls to the dead provider cut: ${saved.toFixed(1)}%`);
