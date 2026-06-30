import { describe, expect, it } from "vitest";
import { CaduceusError, invariant } from "../src/errors.js";

describe("CaduceusError", () => {
  it("carries a stable code and a message", () => {
    const error = new CaduceusError("INVALID_MODEL", "bad model");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("CaduceusError");
    expect(error.code).toBe("INVALID_MODEL");
    expect(error.message).toBe("bad model");
  });
});

describe("invariant", () => {
  it("does nothing when the condition holds", () => {
    expect(() => invariant(true, "NUMERIC", "unreachable")).not.toThrow();
  });

  it("throws a typed error when the condition fails", () => {
    expect(() => invariant(false, "BUDGET_EXCEEDED", "over budget")).toThrowError(CaduceusError);
    try {
      invariant(0, "NO_ROUTE", "no route");
    } catch (error) {
      expect((error as CaduceusError).code).toBe("NO_ROUTE");
    }
  });

  it("narrows the type on the happy path", () => {
    const value: string | undefined = "present";
    invariant(value !== undefined, "INVALID_STATE", "must be present");
    expect(value.length).toBe(7);
  });
});
