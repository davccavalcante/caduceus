import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/canonical.js";

describe("canonicalize", () => {
  it("sorts object keys at every depth", () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("serializes primitives", () => {
    expect(canonicalize(null)).toBe("null");
    expect(canonicalize(true)).toBe("true");
    expect(canonicalize(false)).toBe("false");
    expect(canonicalize("hi")).toBe('"hi"');
    expect(canonicalize(42)).toBe("42");
    expect(canonicalize(10n)).toBe("10");
  });

  it("maps non-finite numbers to null", () => {
    expect(canonicalize(Number.POSITIVE_INFINITY)).toBe("null");
    expect(canonicalize(Number.NaN)).toBe("null");
  });

  it("omits undefined and function members in objects", () => {
    expect(canonicalize({ a: 1, b: undefined, c: () => 1 })).toBe('{"a":1}');
  });

  it("represents arrays and converts undefined items to null", () => {
    expect(canonicalize([1, undefined, "x"])).toBe('[1,null,"x"]');
  });

  it("treats top-level function, undefined, and symbol as null", () => {
    expect(canonicalize(undefined)).toBe("null");
    expect(canonicalize(() => 1)).toBe("null");
    expect(canonicalize(Symbol("s"))).toBe("null");
  });

  it("is stable regardless of key insertion order", () => {
    expect(canonicalize({ x: 1, y: 2 })).toBe(canonicalize({ y: 2, x: 1 }));
  });
});
