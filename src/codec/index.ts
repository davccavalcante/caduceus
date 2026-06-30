// The compatibility matrix, the moat of Caduceus. This module is the only place that knows how each provider
// shapes a request, a response, a token usage, a tool call, and a stream. It encodes one normalized ChatRequest
// into the OpenAI, Anthropic, or Gemini wire body, decodes each provider's response and streaming events back
// into one typed vocabulary, and translates tool definitions and tool calls in both directions. It also runs in
// reverse: `encodeResponse` and `streamChunksOf` synthesize a shape-correct body, which is what lets the offline
// echo dispatch exercise the full encode, dispatch, decode path with no network. It imports only types and the
// error type, so it stays node-free and pure.

import { CaduceusError, invariant } from "../errors.js";
import type {
  ChatRequest,
  ChatResponse,
  Dispatch,
  FinishReason,
  Message,
  ModelDescriptor,
  ProviderShape,
  StreamEvent,
  TokenUsage,
  ToolCall,
  ToolChoice,
  ToolDefinition,
} from "../types.js";

// ----------------------------------------------------------------------------------------------------------------
// Shared helpers
// ----------------------------------------------------------------------------------------------------------------

function asRecord(value: unknown, message: string): Record<string, unknown> {
  invariant(typeof value === "object" && value !== null && !Array.isArray(value), "INVALID_REQUEST", message);
  return value as Record<string, unknown>;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function parseArgsObject(text: string): Record<string, unknown> {
  if (text.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringifyArgs(input: unknown): string {
  return JSON.stringify(input ?? {});
}

const EMPTY_SCHEMA: Record<string, unknown> = { type: "object", properties: {} };

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

// ----------------------------------------------------------------------------------------------------------------
// Finish-reason mapping, in both directions
// ----------------------------------------------------------------------------------------------------------------

function openaiFinish(raw: unknown): FinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool-calls";
    case "content_filter":
      return "content-filter";
    default:
      return "unknown";
  }
}

function toOpenaiFinish(reason: FinishReason): string {
  switch (reason) {
    case "length":
      return "length";
    case "tool-calls":
      return "tool_calls";
    case "content-filter":
      return "content_filter";
    default:
      return "stop";
  }
}

function anthropicStop(raw: unknown): FinishReason {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool-calls";
    case "refusal":
      return "content-filter";
    default:
      return "unknown";
  }
}

function toAnthropicStop(reason: FinishReason): string {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "tool-calls":
      return "tool_use";
    case "content-filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function geminiFinish(raw: unknown): FinishReason {
  switch (raw) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
      return "content-filter";
    default:
      return "unknown";
  }
}

function toGeminiFinish(reason: FinishReason): string {
  switch (reason) {
    case "length":
      return "MAX_TOKENS";
    case "content-filter":
      return "SAFETY";
    default:
      return "STOP";
  }
}

// ----------------------------------------------------------------------------------------------------------------
// Encode request: normalized -> provider wire body
// ----------------------------------------------------------------------------------------------------------------

function systemTextOf(messages: readonly Message[]): string {
  return messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
}

function encodeOpenaiMessages(messages: readonly Message[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      const row: Record<string, unknown> = { role: "tool", content: message.content };
      if (message.toolCallId !== undefined) {
        row["tool_call_id"] = message.toolCallId;
      }
      return row;
    }
    const row: Record<string, unknown> = { role: message.role, content: message.content };
    if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      row["tool_calls"] = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    return row;
  });
}

function encodeOpenaiTools(tools: readonly ToolDefinition[]): unknown[] {
  return tools.map((tool) => {
    const fn: Record<string, unknown> = { name: tool.name, parameters: tool.parameters ?? EMPTY_SCHEMA };
    if (tool.description !== undefined) {
      fn["description"] = tool.description;
    }
    return { type: "function", function: fn };
  });
}

function encodeOpenaiToolChoice(choice: ToolChoice): unknown {
  if (choice === "auto" || choice === "none" || choice === "required") {
    return choice;
  }
  return { type: "function", function: { name: choice.name } };
}

function encodeOpenaiRequest(request: ChatRequest, model: ModelDescriptor): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.model,
    messages: encodeOpenaiMessages(request.messages),
  };
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = encodeOpenaiTools(request.tools);
    if (request.toolChoice !== undefined) {
      body["tool_choice"] = encodeOpenaiToolChoice(request.toolChoice);
    }
  }
  if (request.maxOutputTokens !== undefined) {
    body["max_tokens"] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.topP !== undefined) {
    body["top_p"] = request.topP;
  }
  if (request.stop !== undefined && request.stop.length > 0) {
    body["stop"] = [...request.stop];
  }
  if (request.metadata !== undefined) {
    body["metadata"] = { ...request.metadata };
  }
  return body;
}

function encodeAnthropicRequest(request: ChatRequest, model: ModelDescriptor): Record<string, unknown> {
  const conversation: unknown[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      continue;
    }
    if (message.role === "tool") {
      conversation.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: message.toolCallId ?? "", content: message.content }],
      });
      continue;
    }
    if (message.role === "assistant") {
      const blocks: unknown[] = [];
      if (message.content.length > 0) {
        blocks.push({ type: "text", text: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: parseArgsObject(call.arguments),
        });
      }
      conversation.push({ role: "assistant", content: blocks });
      continue;
    }
    conversation.push({ role: "user", content: message.content });
  }

  const body: Record<string, unknown> = {
    model: model.model,
    messages: conversation,
    max_tokens: request.maxOutputTokens ?? 1024,
  };
  const system = systemTextOf(request.messages);
  if (system.length > 0) {
    body["system"] = system;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => {
      const row: Record<string, unknown> = { name: tool.name, input_schema: tool.parameters ?? EMPTY_SCHEMA };
      if (tool.description !== undefined) {
        row["description"] = tool.description;
      }
      return row;
    });
    if (request.toolChoice !== undefined) {
      body["tool_choice"] = encodeAnthropicToolChoice(request.toolChoice);
    }
  }
  if (request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.topP !== undefined) {
    body["top_p"] = request.topP;
  }
  if (request.stop !== undefined && request.stop.length > 0) {
    body["stop_sequences"] = [...request.stop];
  }
  return body;
}

function encodeAnthropicToolChoice(choice: ToolChoice): unknown {
  if (choice === "auto" || choice === "none") {
    return { type: "auto" };
  }
  if (choice === "required") {
    return { type: "any" };
  }
  return { type: "tool", name: choice.name };
}

function encodeGeminiRequest(request: ChatRequest, _model: ModelDescriptor): Record<string, unknown> {
  const contents: unknown[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      continue;
    }
    if (message.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: message.name ?? message.toolCallId ?? "tool",
              response: { content: message.content },
            },
          },
        ],
      });
      continue;
    }
    if (message.role === "assistant") {
      const parts: unknown[] = [];
      if (message.content.length > 0) {
        parts.push({ text: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        parts.push({ functionCall: { name: call.name, args: parseArgsObject(call.arguments) } });
      }
      contents.push({ role: "model", parts });
      continue;
    }
    contents.push({ role: "user", parts: [{ text: message.content }] });
  }

  const body: Record<string, unknown> = { contents };
  const system = systemTextOf(request.messages);
  if (system.length > 0) {
    body["systemInstruction"] = { parts: [{ text: system }] };
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = [
      {
        functionDeclarations: request.tools.map((tool) => {
          const row: Record<string, unknown> = {
            name: tool.name,
            parameters: tool.parameters ?? EMPTY_SCHEMA,
          };
          if (tool.description !== undefined) {
            row["description"] = tool.description;
          }
          return row;
        }),
      },
    ];
    if (request.toolChoice !== undefined) {
      body["toolConfig"] = { functionCallingConfig: encodeGeminiToolChoice(request.toolChoice) };
    }
  }
  const generationConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) {
    generationConfig["maxOutputTokens"] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    generationConfig["temperature"] = request.temperature;
  }
  if (request.topP !== undefined) {
    generationConfig["topP"] = request.topP;
  }
  if (request.stop !== undefined && request.stop.length > 0) {
    generationConfig["stopSequences"] = [...request.stop];
  }
  if (Object.keys(generationConfig).length > 0) {
    body["generationConfig"] = generationConfig;
  }
  return body;
}

function encodeGeminiToolChoice(choice: ToolChoice): Record<string, unknown> {
  if (choice === "none") {
    return { mode: "NONE" };
  }
  if (choice === "required") {
    return { mode: "ANY" };
  }
  if (choice === "auto") {
    return { mode: "AUTO" };
  }
  return { mode: "ANY", allowedFunctionNames: [choice.name] };
}

/** Encode a normalized request into the wire body for a provider shape. */
export function encodeRequest(shape: ProviderShape, request: ChatRequest, model: ModelDescriptor): unknown {
  switch (shape) {
    case "openai":
    case "openai-compatible":
      return encodeOpenaiRequest(request, model);
    case "anthropic":
      return encodeAnthropicRequest(request, model);
    case "gemini":
      return encodeGeminiRequest(request, model);
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(shape)}`);
  }
}

// ----------------------------------------------------------------------------------------------------------------
// Decode response: provider wire body -> normalized ChatResponse
// ----------------------------------------------------------------------------------------------------------------

function decodeOpenaiToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const calls: ToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i] as Record<string, unknown> | undefined;
    if (entry === undefined) {
      continue;
    }
    const fn = (entry["function"] as Record<string, unknown> | undefined) ?? {};
    calls.push({
      id: stringOr(entry["id"], `call_${i}`),
      name: stringOr(fn["name"], ""),
      arguments: stringOr(fn["arguments"], ""),
    });
  }
  return calls;
}

function decodeOpenaiUsage(raw: unknown): TokenUsage {
  const usage = (raw as Record<string, unknown> | undefined) ?? {};
  const details = (usage["prompt_tokens_details"] as Record<string, unknown> | undefined) ?? {};
  return {
    inputTokens: numberOr(usage["prompt_tokens"], 0),
    outputTokens: numberOr(usage["completion_tokens"], 0),
    cachedTokens: numberOr(details["cached_tokens"], 0),
  };
}

function decodeOpenaiResponse(body: unknown): ChatResponse {
  const root = asRecord(body, "openai response must be an object");
  const choices = root["choices"];
  invariant(
    Array.isArray(choices) && choices.length > 0,
    "INVALID_REQUEST",
    "openai response has no choices",
  );
  const first = asRecord(choices[0], "openai choice must be an object");
  const message = asRecord(first["message"] ?? {}, "openai choice message must be an object");
  return {
    text: stringOr(message["content"], ""),
    toolCalls: decodeOpenaiToolCalls(message["tool_calls"]),
    finishReason: openaiFinish(first["finish_reason"]),
    usage: decodeOpenaiUsage(root["usage"]),
  };
}

function decodeAnthropicResponse(body: unknown): ChatResponse {
  const root = asRecord(body, "anthropic response must be an object");
  const content = root["content"];
  invariant(Array.isArray(content), "INVALID_REQUEST", "anthropic response content must be an array");
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const block of content) {
    const row = block as Record<string, unknown>;
    if (row["type"] === "text") {
      text += stringOr(row["text"], "");
    } else if (row["type"] === "tool_use") {
      toolCalls.push({
        id: stringOr(row["id"], `call_${toolCalls.length}`),
        name: stringOr(row["name"], ""),
        arguments: stringifyArgs(row["input"]),
      });
    }
  }
  const usage = (root["usage"] as Record<string, unknown> | undefined) ?? {};
  return {
    text,
    toolCalls,
    finishReason: anthropicStop(root["stop_reason"]),
    usage: {
      inputTokens: numberOr(usage["input_tokens"], 0),
      outputTokens: numberOr(usage["output_tokens"], 0),
      cachedTokens: numberOr(usage["cache_read_input_tokens"], 0),
    },
  };
}

function decodeGeminiResponse(body: unknown): ChatResponse {
  const root = asRecord(body, "gemini response must be an object");
  const candidates = root["candidates"];
  invariant(
    Array.isArray(candidates) && candidates.length > 0,
    "INVALID_REQUEST",
    "gemini response has no candidates",
  );
  const first = asRecord(candidates[0], "gemini candidate must be an object");
  const content = (first["content"] as Record<string, unknown> | undefined) ?? {};
  const parts = Array.isArray(content["parts"]) ? content["parts"] : [];
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const part of parts) {
    const row = part as Record<string, unknown>;
    if (typeof row["text"] === "string") {
      text += row["text"];
    } else if (row["functionCall"] !== undefined) {
      const fn = row["functionCall"] as Record<string, unknown>;
      const name = stringOr(fn["name"], "");
      toolCalls.push({ id: `call_${toolCalls.length}_${name}`, name, arguments: stringifyArgs(fn["args"]) });
    }
  }
  const usage = (root["usageMetadata"] as Record<string, unknown> | undefined) ?? {};
  const finishReason = toolCalls.length > 0 ? "tool-calls" : geminiFinish(first["finishReason"]);
  return {
    text,
    toolCalls,
    finishReason,
    usage: {
      inputTokens: numberOr(usage["promptTokenCount"], 0),
      outputTokens: numberOr(usage["candidatesTokenCount"], 0),
      cachedTokens: numberOr(usage["cachedContentTokenCount"], 0),
    },
  };
}

/** Decode a provider wire body into a normalized response for a provider shape. */
export function decodeResponse(shape: ProviderShape, body: unknown): ChatResponse {
  switch (shape) {
    case "openai":
    case "openai-compatible":
      return decodeOpenaiResponse(body);
    case "anthropic":
      return decodeAnthropicResponse(body);
    case "gemini":
      return decodeGeminiResponse(body);
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(shape)}`);
  }
}

// ----------------------------------------------------------------------------------------------------------------
// Decode stream: raw provider chunk objects -> normalized StreamEvent iterable
// ----------------------------------------------------------------------------------------------------------------

async function* decodeOpenaiStream(chunks: AsyncIterable<unknown>): AsyncIterable<StreamEvent> {
  for await (const chunk of chunks) {
    const root = chunk as Record<string, unknown>;
    const choices = root["choices"];
    if (!Array.isArray(choices) || choices.length === 0) {
      continue;
    }
    const first = choices[0] as Record<string, unknown>;
    const delta = (first["delta"] as Record<string, unknown> | undefined) ?? {};
    if (typeof delta["content"] === "string" && delta["content"].length > 0) {
      yield { type: "text-delta", text: delta["content"] };
    }
    if (Array.isArray(delta["tool_calls"])) {
      for (const entry of delta["tool_calls"]) {
        const row = entry as Record<string, unknown>;
        const fn = (row["function"] as Record<string, unknown> | undefined) ?? {};
        const event: {
          type: "tool-call-delta";
          index: number;
          id?: string;
          name?: string;
          argumentsDelta?: string;
        } = { type: "tool-call-delta", index: numberOr(row["index"], 0) };
        if (typeof row["id"] === "string") {
          event.id = row["id"];
        }
        if (typeof fn["name"] === "string") {
          event.name = fn["name"];
        }
        if (typeof fn["arguments"] === "string") {
          event.argumentsDelta = fn["arguments"];
        }
        yield event;
      }
    }
    if (first["finish_reason"] !== undefined && first["finish_reason"] !== null) {
      const usage = root["usage"];
      yield usage !== undefined && usage !== null
        ? {
            type: "finish",
            finishReason: openaiFinish(first["finish_reason"]),
            usage: decodeOpenaiUsage(usage),
          }
        : { type: "finish", finishReason: openaiFinish(first["finish_reason"]) };
    }
  }
}

async function* decodeAnthropicStream(chunks: AsyncIterable<unknown>): AsyncIterable<StreamEvent> {
  for await (const chunk of chunks) {
    const root = chunk as Record<string, unknown>;
    const kind = root["type"];
    if (kind === "content_block_start") {
      const block = (root["content_block"] as Record<string, unknown> | undefined) ?? {};
      if (block["type"] === "tool_use") {
        const event: { type: "tool-call-delta"; index: number; id?: string; name?: string } = {
          type: "tool-call-delta",
          index: numberOr(root["index"], 0),
        };
        if (typeof block["id"] === "string") {
          event.id = block["id"];
        }
        if (typeof block["name"] === "string") {
          event.name = block["name"];
        }
        yield event;
      }
    } else if (kind === "content_block_delta") {
      const delta = (root["delta"] as Record<string, unknown> | undefined) ?? {};
      if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
        yield { type: "text-delta", text: delta["text"] };
      } else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
        yield {
          type: "tool-call-delta",
          index: numberOr(root["index"], 0),
          argumentsDelta: delta["partial_json"],
        };
      }
    } else if (kind === "message_delta") {
      const delta = (root["delta"] as Record<string, unknown> | undefined) ?? {};
      const usage = root["usage"];
      const finishReason = anthropicStop(delta["stop_reason"]);
      yield usage !== undefined && usage !== null
        ? {
            type: "finish",
            finishReason,
            usage: {
              inputTokens: numberOr((usage as Record<string, unknown>)["input_tokens"], 0),
              outputTokens: numberOr((usage as Record<string, unknown>)["output_tokens"], 0),
              cachedTokens: numberOr((usage as Record<string, unknown>)["cache_read_input_tokens"], 0),
            },
          }
        : { type: "finish", finishReason };
    }
  }
}

async function* decodeGeminiStream(chunks: AsyncIterable<unknown>): AsyncIterable<StreamEvent> {
  let toolIndex = 0;
  for await (const chunk of chunks) {
    const root = chunk as Record<string, unknown>;
    const candidates = root["candidates"];
    if (!Array.isArray(candidates) || candidates.length === 0) {
      continue;
    }
    const first = candidates[0] as Record<string, unknown>;
    const content = (first["content"] as Record<string, unknown> | undefined) ?? {};
    const parts = Array.isArray(content["parts"]) ? content["parts"] : [];
    for (const part of parts) {
      const row = part as Record<string, unknown>;
      if (typeof row["text"] === "string" && row["text"].length > 0) {
        yield { type: "text-delta", text: row["text"] };
      } else if (row["functionCall"] !== undefined) {
        const fn = row["functionCall"] as Record<string, unknown>;
        const event: { type: "tool-call-delta"; index: number; name?: string; argumentsDelta?: string } = {
          type: "tool-call-delta",
          index: toolIndex++,
        };
        if (typeof fn["name"] === "string") {
          event.name = fn["name"];
        }
        event.argumentsDelta = stringifyArgs(fn["args"]);
        yield event;
      }
    }
    if (first["finishReason"] !== undefined && first["finishReason"] !== null) {
      const usage = root["usageMetadata"];
      const finishReason = geminiFinish(first["finishReason"]);
      yield usage !== undefined && usage !== null
        ? {
            type: "finish",
            finishReason,
            usage: {
              inputTokens: numberOr((usage as Record<string, unknown>)["promptTokenCount"], 0),
              outputTokens: numberOr((usage as Record<string, unknown>)["candidatesTokenCount"], 0),
              cachedTokens: numberOr((usage as Record<string, unknown>)["cachedContentTokenCount"], 0),
            },
          }
        : { type: "finish", finishReason };
    }
  }
}

/** Normalize a provider's raw chunk objects into one typed event stream, prefixed by a `start` event. */
export async function* decodeStream(
  shape: ProviderShape,
  chunks: AsyncIterable<unknown>,
): AsyncIterable<StreamEvent> {
  yield { type: "start" };
  switch (shape) {
    case "openai":
    case "openai-compatible":
      yield* decodeOpenaiStream(chunks);
      return;
    case "anthropic":
      yield* decodeAnthropicStream(chunks);
      return;
    case "gemini":
      yield* decodeGeminiStream(chunks);
      return;
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(shape)}`);
  }
}

/** Collect a normalized event stream into a single {@link ChatResponse}. */
export async function collectStream(stream: AsyncIterable<StreamEvent>): Promise<ChatResponse> {
  let text = "";
  let finishReason: FinishReason = "unknown";
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const argsByIndex = new Map<number, { id: string; name: string; args: string }>();
  for await (const event of stream) {
    if (event.type === "text-delta") {
      text += event.text;
    } else if (event.type === "tool-call-delta") {
      const current = argsByIndex.get(event.index) ?? { id: `call_${event.index}`, name: "", args: "" };
      argsByIndex.set(event.index, {
        id: event.id ?? current.id,
        name: event.name ?? current.name,
        args: current.args + (event.argumentsDelta ?? ""),
      });
    } else if (event.type === "finish") {
      finishReason = event.finishReason;
      if (event.usage !== undefined) {
        usage = event.usage;
      }
    }
  }
  const toolCalls: ToolCall[] = [...argsByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, value]) => ({ id: value.id, name: value.name, arguments: value.args }));
  return { text, toolCalls, finishReason, usage };
}

// ----------------------------------------------------------------------------------------------------------------
// Encode response and stream chunks: normalized -> provider wire body (the inverse, used by the echo dispatch)
// ----------------------------------------------------------------------------------------------------------------

function encodeOpenaiResponse(response: ChatResponse, model: ModelDescriptor): Record<string, unknown> {
  const message: Record<string, unknown> = { role: "assistant", content: response.text };
  if (response.toolCalls.length > 0) {
    message["tool_calls"] = response.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return {
    id: `chatcmpl-${model.id}`,
    object: "chat.completion",
    model: model.model,
    choices: [{ index: 0, message, finish_reason: toOpenaiFinish(response.finishReason) }],
    usage: {
      prompt_tokens: response.usage.inputTokens,
      completion_tokens: response.usage.outputTokens,
      total_tokens: response.usage.inputTokens + response.usage.outputTokens,
      prompt_tokens_details: { cached_tokens: response.usage.cachedTokens },
    },
  };
}

function encodeAnthropicResponse(response: ChatResponse, model: ModelDescriptor): Record<string, unknown> {
  const content: unknown[] = [];
  if (response.text.length > 0 || response.toolCalls.length === 0) {
    content.push({ type: "text", text: response.text });
  }
  for (const call of response.toolCalls) {
    content.push({ type: "tool_use", id: call.id, name: call.name, input: parseArgsObject(call.arguments) });
  }
  return {
    id: `msg_${model.id}`,
    type: "message",
    role: "assistant",
    model: model.model,
    content,
    stop_reason: toAnthropicStop(response.finishReason),
    usage: {
      input_tokens: response.usage.inputTokens,
      output_tokens: response.usage.outputTokens,
      cache_read_input_tokens: response.usage.cachedTokens,
    },
  };
}

function encodeGeminiResponse(response: ChatResponse, _model: ModelDescriptor): Record<string, unknown> {
  const parts: unknown[] = [];
  if (response.text.length > 0 || response.toolCalls.length === 0) {
    parts.push({ text: response.text });
  }
  for (const call of response.toolCalls) {
    parts.push({ functionCall: { name: call.name, args: parseArgsObject(call.arguments) } });
  }
  return {
    candidates: [{ content: { role: "model", parts }, finishReason: toGeminiFinish(response.finishReason) }],
    usageMetadata: {
      promptTokenCount: response.usage.inputTokens,
      candidatesTokenCount: response.usage.outputTokens,
      cachedContentTokenCount: response.usage.cachedTokens,
    },
  };
}

/** Synthesize a shape-correct response body from a normalized response (the inverse of {@link decodeResponse}). */
export function encodeResponse(
  shape: ProviderShape,
  response: ChatResponse,
  model: ModelDescriptor,
): unknown {
  switch (shape) {
    case "openai":
    case "openai-compatible":
      return encodeOpenaiResponse(response, model);
    case "anthropic":
      return encodeAnthropicResponse(response, model);
    case "gemini":
      return encodeGeminiResponse(response, model);
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(shape)}`);
  }
}

function splitWords(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const words = text.split(/(\s+)/).filter((piece) => piece.length > 0);
  return words.length > 0 ? words : [text];
}

function openaiChunks(response: ChatResponse): unknown[] {
  const chunks: unknown[] = [];
  for (const piece of splitWords(response.text)) {
    chunks.push({ choices: [{ index: 0, delta: { content: piece } }] });
  }
  chunks.push({
    choices: [{ index: 0, delta: {}, finish_reason: toOpenaiFinish(response.finishReason) }],
    usage: {
      prompt_tokens: response.usage.inputTokens,
      completion_tokens: response.usage.outputTokens,
      prompt_tokens_details: { cached_tokens: response.usage.cachedTokens },
    },
  });
  return chunks;
}

function anthropicChunks(response: ChatResponse): unknown[] {
  const chunks: unknown[] = [{ type: "content_block_start", index: 0, content_block: { type: "text" } }];
  for (const piece of splitWords(response.text)) {
    chunks.push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } });
  }
  chunks.push({
    type: "message_delta",
    delta: { stop_reason: toAnthropicStop(response.finishReason) },
    usage: {
      input_tokens: response.usage.inputTokens,
      output_tokens: response.usage.outputTokens,
      cache_read_input_tokens: response.usage.cachedTokens,
    },
  });
  return chunks;
}

function geminiChunks(response: ChatResponse): unknown[] {
  const chunks: unknown[] = [];
  for (const piece of splitWords(response.text)) {
    chunks.push({ candidates: [{ content: { role: "model", parts: [{ text: piece }] } }] });
  }
  chunks.push({
    candidates: [
      { content: { role: "model", parts: [] }, finishReason: toGeminiFinish(response.finishReason) },
    ],
    usageMetadata: {
      promptTokenCount: response.usage.inputTokens,
      candidatesTokenCount: response.usage.outputTokens,
      cachedContentTokenCount: response.usage.cachedTokens,
    },
  });
  return chunks;
}

/** Synthesize shape-correct streaming chunk objects from a normalized response, for offline streaming. */
export function streamChunksOf(shape: ProviderShape, response: ChatResponse): unknown[] {
  switch (shape) {
    case "openai":
    case "openai-compatible":
      return openaiChunks(response);
    case "anthropic":
      return anthropicChunks(response);
    case "gemini":
      return geminiChunks(response);
    default:
      throw new CaduceusError("INVALID_SHAPE", `unknown provider shape ${String(shape)}`);
  }
}

// ----------------------------------------------------------------------------------------------------------------
// The offline echo dispatch
// ----------------------------------------------------------------------------------------------------------------

/** Options for {@link createEchoDispatch}. */
export interface EchoDispatchOptions {
  /** The answer text each call returns; default echoes the last user message and the model id. */
  readonly answer?: (request: ChatRequest, model: ModelDescriptor) => string;
  /** When this returns true for a call, the dispatch rejects with DISPATCH_FAILED, to exercise failover. */
  readonly failOn?: (call: { model: ModelDescriptor; shape: ProviderShape }) => boolean;
  /** Fixed usage to report; default estimates input from the request and output from the answer. */
  readonly usage?: TokenUsage;
}

function lastUserText(request: ChatRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i];
    if (message !== undefined && message.role === "user") {
      return message.content;
    }
  }
  return request.messages[request.messages.length - 1]?.content ?? "";
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

function estimateUsage(request: ChatRequest, answer: string): TokenUsage {
  const input = request.messages.map((message) => message.content).join("\n");
  return {
    inputTokens: Math.ceil(input.length / 4),
    outputTokens: Math.ceil(answer.length / 4),
    cachedTokens: 0,
  };
}

/**
 * A deterministic, offline {@link Dispatch}. It produces a shape-correct response for the call's provider shape,
 * so the full encode, dispatch, decode path runs end to end with no network. It is the dispatch behind the CLI
 * `--mock` flag, the tests, and the examples; `failOn` makes a chosen model fail so failover and circuit
 * breaking can be demonstrated. Real deployments inject a dispatch backed by a provider or the Node fetch dispatch.
 */
export function createEchoDispatch(options: EchoDispatchOptions = {}): Dispatch {
  return (call) => {
    if (options.failOn?.({ model: call.model, shape: call.shape }) === true) {
      return Promise.reject(
        new CaduceusError("DISPATCH_FAILED", `echo dispatch failed for ${call.model.id} as configured`),
      );
    }
    const answer = options.answer
      ? options.answer(call.request, call.model)
      : `[caduceus echo via ${call.model.id}] ${firstLine(lastUserText(call.request))}`;
    const usage = options.usage ?? estimateUsage(call.request, answer);
    const response: ChatResponse = { text: answer, toolCalls: [], finishReason: "stop", usage };
    if (call.stream) {
      return Promise.resolve({
        kind: "stream",
        status: 200,
        chunks: fromArray(streamChunksOf(call.shape, response)),
      });
    }
    return Promise.resolve({
      kind: "json",
      status: 200,
      body: encodeResponse(call.shape, response, call.model),
    });
  };
}
