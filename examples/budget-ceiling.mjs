// Enforce a hard USD ceiling per request. Run `pnpm build` first, then `node examples/budget-ceiling.mjs`. The
// transport forecasts each candidate before calling it, skips the ones that would breach the ceiling, and raises
// a typed BUDGET_EXCEEDED when nothing affordable remains.

import { Caduceus, CaduceusError, createEchoDispatch, defineModel, defineProvider } from "../dist/node/index.js";

const providers = [
  defineProvider({ id: "openai", shape: "openai" }),
  defineProvider({ id: "anthropic", shape: "anthropic" }),
  defineProvider({ id: "google", shape: "gemini" }),
];
const models = [
  defineModel({ id: "gpt", provider: "openai", model: "gpt-5", cost: { inputPerMTok: 5, outputPerMTok: 15 }, quality: 0.9 }),
  defineModel({ id: "sonnet", provider: "anthropic", model: "claude-sonnet-4-6", cost: { inputPerMTok: 3, outputPerMTok: 15 }, quality: 0.85 }),
  defineModel({ id: "flash", provider: "google", model: "gemini-flash", cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 }, quality: 0.6 }),
];

const caduceus = new Caduceus({ dispatch: createEchoDispatch(), providers, models, strategy: "quality-first" });
const request = { messages: [{ role: "user", content: "Explain a circuit breaker briefly." }] };

// A ceiling that excludes the frontier models but allows the cheap one.
const result = await caduceus.complete(request, { budgetUsd: 0.002 });
console.log(`affordable route -> winner ${result.winner.model} at ${result.totalCostUsd.toFixed(6)} USD`);
for (const attempt of result.attempts) {
  const cost = attempt.costUsd !== undefined ? ` (${attempt.costUsd.toFixed(6)} USD)` : "";
  console.log(`  ${attempt.model}: ${attempt.outcome}${cost}`);
}

// A ceiling below every candidate raises a typed error.
try {
  await caduceus.complete(request, { models: ["gpt"], budgetUsd: 0 });
} catch (error) {
  if (error instanceof CaduceusError) {
    console.log(`\nhard ceiling -> ${error.code}: ${error.message}`);
  }
}
