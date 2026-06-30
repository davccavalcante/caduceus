// The single error type for Caduceus. Every failure carries a stable, machine-readable code so callers branch
// on `error.code`, never on message text. `invariant` is the one assertion helper the whole library uses.

/** Stable, machine-readable error codes. Callers branch on these, never on the message. */
export type CaduceusErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_PROVIDER"
  | "INVALID_MODEL"
  | "INVALID_REQUEST"
  | "INVALID_STRATEGY"
  | "INVALID_SHAPE"
  | "BUDGET_EXCEEDED"
  | "NO_ROUTE"
  | "DISPATCH_FAILED"
  | "RATE_LIMITED"
  | "INVALID_STATE"
  | "INVALID_SNAPSHOT"
  | "NUMERIC";

/** The one error type the library throws. */
export class CaduceusError extends Error {
  readonly code: CaduceusErrorCode;

  constructor(code: CaduceusErrorCode, message: string) {
    super(message);
    this.name = "CaduceusError";
    this.code = code;
  }
}

/** Throw a {@link CaduceusError} with `code` unless `condition` holds. Narrows the type on the happy path. */
export function invariant(condition: unknown, code: CaduceusErrorCode, message: string): asserts condition {
  if (!condition) {
    throw new CaduceusError(code, message);
  }
}
