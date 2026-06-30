// The auditable route trace, the answer to the gateway black box. Every route records which models were tried,
// in what order, what each breaker's state was, what each attempt cost and how long it took, and which model
// finally answered. That record renders to JSON, Graphviz DOT, or Mermaid as a transport graph, exposes the
// provenance of the answer, and can be sealed with a SHA-256 digest over the Web Crypto API for tamper-evidence,
// all node-free so it runs on the edge and in the browser.

import { canonicalize } from "../canonical.js";
import type { RouteAttempt, StrategyKind } from "../types.js";

/** A structural winner reference, satisfied by both a branded {@link ModelRef} and a loaded trace. */
export interface TraceWinner {
  readonly model: string;
  readonly provider: string;
}

/** The minimal shape both a completed route and a streaming route satisfy, enough to render and seal. */
export interface TraceLike {
  readonly request: string;
  readonly strategy: StrategyKind | string;
  readonly attempts: readonly RouteAttempt[];
  readonly winner?: TraceWinner;
  readonly totalCostUsd?: number;
}

/** Which model produced the answer, or undefined when no attempt succeeded. */
export function provenanceOf(trace: TraceLike): TraceWinner | undefined {
  if (trace.winner !== undefined) {
    return trace.winner;
  }
  for (const attempt of trace.attempts) {
    if (attempt.outcome === "success") {
      return { model: attempt.model, provider: attempt.provider };
    }
  }
  return undefined;
}

/** A plain serializable view of a trace, for JSON output and sealing. */
export function traceJson(trace: TraceLike): Record<string, unknown> {
  const view: Record<string, unknown> = {
    request: trace.request,
    strategy: trace.strategy,
    attempts: trace.attempts.map((attempt) => ({ ...attempt })),
  };
  if (trace.winner !== undefined) {
    view["winner"] = { ...trace.winner };
  }
  if (trace.totalCostUsd !== undefined) {
    view["totalCostUsd"] = trace.totalCostUsd;
  }
  return view;
}

function escapeDot(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function attemptLabel(attempt: RouteAttempt): string {
  const parts = [
    `${attempt.model}`,
    `${attempt.provider} / ${attempt.shape}`,
    `${attempt.outcome} | breaker ${attempt.breakerState}`,
  ];
  if (attempt.costUsd !== undefined) {
    parts.push(`${attempt.costUsd.toFixed(6)} USD`);
  }
  if (attempt.latencyMs !== undefined) {
    parts.push(`${attempt.latencyMs} ms`);
  }
  if (attempt.error !== undefined) {
    parts.push(`error: ${attempt.error}`);
  }
  return parts.join("\n");
}

/** Render a route trace to Graphviz DOT: a request node feeding the ordered attempts, the winner highlighted. */
export function renderTraceDot(trace: TraceLike): string {
  const lines = ["digraph caduceus_route {", "  rankdir=LR;", '  node [shape=box, fontname="monospace"];'];
  lines.push(`  "req" [label="${escapeDot(`request\n${String(trace.strategy)}`)}", shape=oval];`);
  const winner = provenanceOf(trace);
  trace.attempts.forEach((attempt, index) => {
    const isWinner = winner !== undefined && winner.model === attempt.model && attempt.outcome === "success";
    const style = isWinner ? ', style=filled, fillcolor="#d6f5d6"' : "";
    lines.push(`  "a${index}" [label="${escapeDot(attemptLabel(attempt))}"${style}];`);
  });
  if (trace.attempts.length > 0) {
    lines.push('  "req" -> "a0";');
    for (let i = 1; i < trace.attempts.length; i++) {
      lines.push(`  "a${i - 1}" -> "a${i}";`);
    }
  }
  lines.push("}");
  return lines.join("\n");
}

/** Render a route trace to a Mermaid flowchart. */
export function renderTraceMermaid(trace: TraceLike): string {
  const lines = ["flowchart LR", `  req["request: ${String(trace.strategy)}"]`];
  const winner = provenanceOf(trace);
  trace.attempts.forEach((attempt, index) => {
    const label = `${attempt.model} (${attempt.outcome})`;
    lines.push(`  a${index}["${label}"]`);
    if (winner !== undefined && winner.model === attempt.model && attempt.outcome === "success") {
      lines.push(`  style a${index} fill:#d6f5d6`);
    }
  });
  if (trace.attempts.length > 0) {
    lines.push("  req --> a0");
    for (let i = 1; i < trace.attempts.length; i++) {
      lines.push(`  a${i - 1} --> a${i}`);
    }
  }
  return lines.join("\n");
}

/** Compute the lowercase hexadecimal SHA-256 digest of a string via the Web Crypto API. */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Seal a trace with the SHA-256 digest of its canonical JSON, an integrity seal, not a signature. */
export function sealTrace(trace: TraceLike): Promise<string> {
  return sha256Hex(canonicalize(traceJson(trace)));
}

/** Whether a seal still matches a trace's current content. */
export async function verifyTraceSeal(trace: TraceLike, seal: string): Promise<boolean> {
  const recomputed = await sealTrace(trace);
  return recomputed === seal;
}
