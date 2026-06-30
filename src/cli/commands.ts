// The command logic behind the Caduceus CLI, kept separate from the executable shell so it can be unit-tested
// in-process with injected IO, never by spawning the tsx wrapper (whose signal forwarding masks exit codes). The
// CLI carries no provider credentials, so `route` dispatches with the deterministic offline echo; real runs use
// the library API with the Node fetch dispatch or an injected one. Exit codes: 0 ok, 2 usage or input error, 21 no
// route could be completed, 30 a budget ceiling was exceeded.

import { writeFileSync } from "node:fs";
import type {
  ModelDescriptor,
  ModelId,
  ProviderDescriptor,
  RouteOptions,
  RoutePlan,
  RouteResult,
  StrategyKind,
} from "../node/index.js";
import {
  Caduceus,
  CaduceusError,
  createEchoDispatch,
  isStrategyKind,
  loadModels,
  loadProviders,
  loadRequest,
  loadTrace,
  renderTraceDot,
  renderTraceMermaid,
  traceJson,
} from "../node/index.js";

/** Injected output sinks so the command logic never touches process streams directly. */
export interface CliIO {
  write: (line: string) => void;
  error: (line: string) => void;
}

const VERSION = "1.0.0";

const HELP = `caduceus <command> [options]

Commands:
  providers --providers <p.json> --models <m.json>     list the registered provider and model pool
  plan <request.json> --providers <p.json> --models <m.json>   show the strategy ordering and a cost forecast, no network
  route <request.json> --providers <p.json> --models <m.json> --mock   route offline with the deterministic echo dispatch
  trace <trace.json>                                   render a saved route trace to DOT, Mermaid, or JSON

Options:
  --providers <p.json>   the provider roster (a JSON array of provider descriptors)
  --models <m.json>      the model roster (a JSON array of model descriptors)
  --strategy <kind>      cost-then-quality (default), cost-first, quality-first, latency-first, weighted, round-robin, sequential-cascade
  --only <id,id>         restrict routing to these model ids
  --budget <usd>         a hard per-request USD ceiling
  --mock                 route with the deterministic offline echo dispatch (required by route; no provider keys)
  --out <trace.json>     write the full route result to a file
  --format <fmt>         trace: dot (default), mermaid, or json
  --json                 emit JSON
  --help, -h             show this help
  --version, -v          show the version

Exit codes: 0 ok, 2 usage or input error, 21 no route, 30 budget exceeded`;

interface ParsedArgs {
  command: string | undefined;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  const valued = new Set(["providers", "models", "strategy", "only", "budget", "out", "format"]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (valued.has(key) && next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    } else if (token.startsWith("-")) {
      flags.set(token.slice(1), true);
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0], positionals: positionals.slice(1), flags };
}

function requirePositionals(positionals: string[], n: number, usage: string): void {
  if (positionals.length < n) {
    throw new CaduceusError("INVALID_CONFIG", `missing argument, usage: ${usage}`);
  }
}

function requireFlag(flags: Map<string, string | boolean>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== "string") {
    throw new CaduceusError("INVALID_CONFIG", `the --${name} <file> argument is required`);
  }
  return value;
}

function loadPool(flags: Map<string, string | boolean>): {
  providers: ProviderDescriptor[];
  models: ModelDescriptor[];
} {
  const providers = loadProviders(requireFlag(flags, "providers"));
  const models = loadModels(requireFlag(flags, "models"));
  return { providers, models };
}

function routeOptions(flags: Map<string, string | boolean>): RouteOptions {
  const options: RouteOptions = {};
  const strategy = flags.get("strategy");
  if (typeof strategy === "string") {
    if (!isStrategyKind(strategy)) {
      throw new CaduceusError("INVALID_STRATEGY", `unknown strategy ${strategy}`);
    }
    (options as { strategy?: StrategyKind }).strategy = strategy;
  }
  const only = flags.get("only");
  if (typeof only === "string") {
    const ids = only
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    (options as { models?: readonly ModelId[] }).models = ids as ModelId[];
  }
  const budget = flags.get("budget");
  if (typeof budget === "string") {
    const value = Number(budget);
    if (!Number.isFinite(value) || value < 0) {
      throw new CaduceusError("INVALID_CONFIG", `--budget must be a non-negative number, got ${budget}`);
    }
    (options as { budgetUsd?: number }).budgetUsd = value;
  }
  return options;
}

function newTransport(flags: Map<string, string | boolean>): Caduceus {
  const { providers, models } = loadPool(flags);
  return new Caduceus({ dispatch: createEchoDispatch(), providers, models });
}

function providersCommand(flags: Map<string, string | boolean>, json: boolean, io: CliIO): number {
  const { providers, models } = loadPool(flags);
  if (json) {
    io.write(JSON.stringify({ providers, models }, null, 2));
    return 0;
  }
  io.write(`providers (${providers.length}):`);
  for (const provider of providers) {
    io.write(`  ${provider.id} [${provider.shape}]${provider.baseUrl ? ` ${provider.baseUrl}` : ""}`);
  }
  io.write(`models (${models.length}):`);
  for (const model of models) {
    const rank = model.cost.inputPerMTok + model.cost.outputPerMTok;
    io.write(
      `  ${model.id} -> ${model.provider}/${model.model} cost ${rank.toFixed(2)}/MTok quality ${(model.quality ?? 0.5).toFixed(2)}`,
    );
  }
  return 0;
}

function formatPlan(plan: RoutePlan): string {
  const lines = [`strategy ${plan.strategy}, forecast ${plan.estimatedCostUsd.toFixed(6)} USD`, "order:"];
  plan.candidates.forEach((candidate, index) => {
    lines.push(
      `  ${index + 1}. ${candidate.model} (${candidate.provider}/${candidate.shape}) ~ ${candidate.estimatedCostUsd.toFixed(6)} USD`,
    );
  });
  return lines.join("\n");
}

function planCommand(
  positionals: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  io: CliIO,
): number {
  requirePositionals(positionals, 1, "caduceus plan <request.json> --providers <p.json> --models <m.json>");
  const request = loadRequest(positionals[0] as string);
  const transport = newTransport(flags);
  const plan = transport.plan(request, routeOptions(flags));
  io.write(json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
  return 0;
}

function formatRoute(result: RouteResult): string {
  const lines = [
    `request ${result.request}`,
    `strategy ${result.strategy}`,
    `winner ${result.winner.model} (${result.winner.provider})`,
    `answer: ${result.response.text}`,
    `cost: ${result.totalCostUsd.toFixed(6)} USD (${result.response.usage.inputTokens} in, ${result.response.usage.outputTokens} out)`,
    "attempts:",
  ];
  for (const attempt of result.attempts) {
    const cost = attempt.costUsd !== undefined ? ` ${attempt.costUsd.toFixed(6)} USD` : "";
    const latency = attempt.latencyMs !== undefined ? ` ${attempt.latencyMs}ms` : "";
    lines.push(`  ${attempt.model} ${attempt.outcome} (breaker ${attempt.breakerState})${cost}${latency}`);
  }
  return lines.join("\n");
}

async function routeCommand(
  positionals: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  io: CliIO,
): Promise<number> {
  requirePositionals(
    positionals,
    1,
    "caduceus route <request.json> --providers <p.json> --models <m.json> --mock",
  );
  if (!flags.has("mock")) {
    io.error("route requires --mock: the CLI carries no provider credentials.");
    io.error("Use the library API with the Node fetch dispatch for real provider routing, or pass --mock.");
    return 2;
  }
  const request = loadRequest(positionals[0] as string);
  const transport = newTransport(flags);
  const result = await transport.complete(request, routeOptions(flags));
  const out = flags.get("out");
  if (typeof out === "string") {
    writeFileSync(out, JSON.stringify(result, null, 2));
    io.write(`wrote route result to ${out}`);
  }
  io.write(json ? JSON.stringify(result, null, 2) : formatRoute(result));
  return 0;
}

function traceCommand(
  positionals: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  io: CliIO,
): number {
  requirePositionals(positionals, 1, "caduceus trace <trace.json>");
  const trace = loadTrace(positionals[0] as string);
  const format = json ? "json" : (flags.get("format") ?? "dot");
  if (format === "json") {
    io.write(JSON.stringify(traceJson(trace), null, 2));
  } else if (format === "mermaid") {
    io.write(renderTraceMermaid(trace));
  } else if (format === "dot") {
    io.write(renderTraceDot(trace));
  } else {
    throw new CaduceusError(
      "INVALID_CONFIG",
      `--format must be dot, mermaid, or json, got ${String(format)}`,
    );
  }
  return 0;
}

/** Run one CLI invocation. Returns the process exit code. */
export async function run(argv: readonly string[], io: CliIO): Promise<number> {
  const { command, positionals, flags } = parseArgs(argv);

  if (flags.has("version") || flags.has("v")) {
    io.write(VERSION);
    return 0;
  }
  if (flags.has("help") || flags.has("h") || command === undefined) {
    io.write(HELP);
    return 0;
  }

  const json = flags.has("json") || flags.get("format") === "json";
  try {
    switch (command) {
      case "providers":
        return providersCommand(flags, json, io);
      case "plan":
        return planCommand(positionals, flags, json, io);
      case "route":
        return await routeCommand(positionals, flags, json, io);
      case "trace":
        return traceCommand(positionals, flags, json, io);
      default:
        io.error(`unknown command: ${command}`);
        io.write(HELP);
        return 2;
    }
  } catch (error) {
    if (error instanceof CaduceusError) {
      io.error(`${error.code}: ${error.message}`);
      if (error.code === "BUDGET_EXCEEDED") {
        return 30;
      }
      if (error.code === "NO_ROUTE") {
        return 21;
      }
      return 2;
    }
    io.error(`error: ${(error as Error).message ?? String(error)}`);
    return 2;
  }
}
