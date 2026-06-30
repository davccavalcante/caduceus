// Show how each of the seven routing strategies orders the same pool, with no network. Run `pnpm build` first,
// then `node examples/strategies.mjs`. The transport never hides which model it would pick; the ordering is a
// pure function of the strategy plus each model's cost, quality, and latency.

import { Caduceus, createEchoDispatch, defineModel, defineProvider } from "../dist/node/index.js";
import { STRATEGY_KINDS } from "../dist/strategy/index.js";

const providers = [
  defineProvider({ id: "openai", shape: "openai" }),
  defineProvider({ id: "anthropic", shape: "anthropic" }),
  defineProvider({ id: "google", shape: "gemini" }),
  defineProvider({ id: "local", shape: "openai-compatible" }),
];

const models = [
  defineModel({ id: "gpt", provider: "openai", model: "gpt-5", cost: { inputPerMTok: 5, outputPerMTok: 15 }, quality: 0.9, latencyHint: 800 }),
  defineModel({ id: "sonnet", provider: "anthropic", model: "claude-sonnet-4-6", cost: { inputPerMTok: 3, outputPerMTok: 15 }, quality: 0.85, latencyHint: 600 }),
  defineModel({ id: "flash", provider: "google", model: "gemini-flash", cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 }, quality: 0.6, latencyHint: 300 }),
  defineModel({ id: "local", provider: "local", model: "llama-local", cost: { inputPerMTok: 0, outputPerMTok: 0 }, quality: 0.5, latencyHint: 200, weight: 0.2 }),
];

const caduceus = new Caduceus({ dispatch: createEchoDispatch(), providers, models });
const request = { messages: [{ role: "user", content: "Summarize a transport layer." }] };

for (const strategy of STRATEGY_KINDS) {
  const plan = caduceus.plan(request, { strategy });
  const order = plan.candidates.map((candidate) => candidate.model).join(" -> ");
  console.log(`${strategy.padEnd(20)} ${order}`);
}
