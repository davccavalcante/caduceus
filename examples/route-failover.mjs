// Route a request across three heterogeneous providers and fail over when the cheaper models are down. Run
// `pnpm build` first, then `node examples/route-failover.mjs`. Every model speaks a different wire shape; the
// transport normalizes all three, records every attempt, and exposes which model finally answered.

import { Caduceus, createEchoDispatch, defineModel, defineProvider } from "../dist/node/index.js";
import { provenanceOf, renderTraceDot } from "../dist/trace/index.js";

const providers = [
  defineProvider({ id: "openai", shape: "openai", baseUrl: "https://api.openai.com/v1" }),
  defineProvider({ id: "anthropic", shape: "anthropic" }),
  defineProvider({ id: "google", shape: "gemini" }),
];

const models = [
  defineModel({ id: "gpt", provider: "openai", model: "gpt-5", cost: { inputPerMTok: 5, outputPerMTok: 15 }, quality: 0.9 }),
  defineModel({ id: "sonnet", provider: "anthropic", model: "claude-sonnet-4-6", cost: { inputPerMTok: 3, outputPerMTok: 15 }, quality: 0.85 }),
  defineModel({ id: "flash", provider: "google", model: "gemini-flash", cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 }, quality: 0.6 }),
];

// The two cheapest providers are down; the transport fails over to the frontier model.
const dispatch = createEchoDispatch({ failOn: ({ model }) => model.id === "flash" || model.id === "sonnet" });
const caduceus = new Caduceus({ dispatch, providers, models, strategy: "cost-first" });

const request = { messages: [{ role: "user", content: "Give me one routing strategy in a sentence." }] };

const result = await caduceus.complete(request);

console.log("winner:", provenanceOf(result));
console.log("answer:", result.response.text);
console.log("cost: ", `${result.totalCostUsd.toFixed(6)} USD`);
console.log("attempts:");
for (const attempt of result.attempts) {
  console.log(`  ${attempt.model} (${attempt.provider}/${attempt.shape}) -> ${attempt.outcome}`);
}
console.log("\ntransport graph (DOT):");
console.log(renderTraceDot(result));
