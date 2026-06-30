// Canonical JSON serialization. Object keys are emitted in sorted order at every depth so the same logical
// value always produces the same string, which is what makes a route trace seal reproducible across runtimes.
// Non-finite numbers serialize to null, undefined members are omitted, and bigint becomes its decimal digits.

function canonicalValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "number") {
    return Number.isFinite(value as number) ? String(value) : "null";
  }
  if (kind === "bigint") {
    return (value as bigint).toString();
  }
  if (kind === "boolean") {
    return value ? "true" : "false";
  }
  if (kind === "string") {
    return JSON.stringify(value);
  }
  if (kind === "function" || kind === "undefined" || kind === "symbol") {
    return "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalValue(item === undefined ? null : item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && typeof v !== "function" && typeof v !== "symbol")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalValue(v)}`).join(",")}}`;
}

/** Serialize a value to canonical JSON with sorted keys at every depth. */
export function canonicalize(value: unknown): string {
  return canonicalValue(value);
}
