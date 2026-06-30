// Watch a circuit breaker trip, skip a failing model, then recover after a cooldown. Run `pnpm build` first,
// then `node examples/circuit-breaker.mjs`. Time is injected as a clock so the cooldown is deterministic; no
// timers, no waiting.

import { Caduceus, createEchoDispatch, defineModel, defineProvider } from "../dist/node/index.js";

const providers = [
  defineProvider({ id: "google", shape: "gemini" }),
  defineProvider({ id: "anthropic", shape: "anthropic" }),
];
const models = [
  defineModel({ id: "flash", provider: "google", model: "gemini-flash", cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 }, quality: 0.6 }),
  defineModel({ id: "sonnet", provider: "anthropic", model: "claude-sonnet-4-6", cost: { inputPerMTok: 3, outputPerMTok: 15 }, quality: 0.85 }),
];

// The cheapest model is down; a mutable clock drives the breaker's cooldown.
let time = 0;
const clock = { now: () => time };
const dispatch = createEchoDispatch({ failOn: ({ model }) => model.id === "flash" });
const caduceus = new Caduceus({
  dispatch,
  providers,
  models,
  clock,
  strategy: "cost-first",
  breaker: { failureThreshold: 2, cooldownMs: 1000 },
});

const request = { messages: [{ role: "user", content: "ping" }] };

async function route(label) {
  const result = await caduceus.complete(request);
  const flash = result.attempts.find((attempt) => attempt.model === "flash");
  console.log(`${label.padEnd(28)} flash: ${flash?.outcome.padEnd(13)} winner: ${result.winner.model}`);
}

await route("request 1 (failure 1)");
await route("request 2 (failure 2, trips)");
await route("request 3 (open, skipped)");
console.log(`breaker after 3: ${JSON.stringify(caduceus.breakerSnapshot().flash)}`);

time += 1000; // advance past the cooldown
console.log("\n... cooldown elapsed ...\n");
await route("request 4 (half-open probe)");
console.log(`breaker after probe: ${JSON.stringify(caduceus.breakerSnapshot().flash)}`);
