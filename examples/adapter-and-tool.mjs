// Drop Caduceus into what you already have. Run `pnpm build` first, then `node examples/adapter-and-tool.mjs`.
// A Vercel AI SDK style generate function becomes the transport's dispatch; the transport is exposed both as a
// framework-agnostic tool and as a @takk/coryphaeus AgentClient, with no provider SDK imported here.

import { Caduceus, defineModel, defineProvider } from "../dist/node/index.js";
import { agentClientFromCaduceus, createTransportTool, dispatchFromVercel } from "../dist/adapter/index.js";

// A stand-in for `generateText` from the Vercel AI SDK; in production you would close over the real call.
async function fakeGenerateText(input) {
  return {
    text: `[${input.model}] ${input.messages.at(-1)?.content ?? ""}`,
    usage: { promptTokens: 40, completionTokens: 12 },
    finishReason: "stop",
  };
}

const providers = [defineProvider({ id: "vercel", shape: "openai-compatible" })];
const models = [
  defineModel({ id: "primary", provider: "vercel", model: "gpt-5", cost: { inputPerMTok: 5, outputPerMTok: 15 }, quality: 0.9 }),
  defineModel({ id: "backup", provider: "vercel", model: "claude-sonnet-4-6", cost: { inputPerMTok: 3, outputPerMTok: 15 }, quality: 0.85 }),
];

const caduceus = new Caduceus({ dispatch: dispatchFromVercel(fakeGenerateText), providers, models, strategy: "quality-first" });

// 1) As a framework-agnostic tool (register the schema with an MCP server or any tool-calling API).
const tool = createTransportTool(caduceus);
const toolResult = await tool.handler({ messages: [{ role: "user", content: "route me" }] });
console.log("tool name:", tool.name);
console.log("tool winner:", toolResult.winner, "text:", toolResult.text);

// 2) As a @takk/coryphaeus AgentClient, feeding the orchestrator's agent pool.
const client = agentClientFromCaduceus(caduceus);
const invoked = await client.invoke({
  role: "worker",
  task: "Draft a one-line summary.",
  system: "Be terse.",
  agent: { id: "agent-1" },
  priorContributions: [],
});
console.log("agent client content:", invoked.content);
