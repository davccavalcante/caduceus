import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CliIO, run } from "../src/cli/commands.js";

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { write: (line) => out.push(line), error: (line) => err.push(line) }, out, err };
}

let dir: string;
let providersPath: string;
let modelsPath: string;
let emptyModelsPath: string;
let requestPath: string;
let tracePath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "caduceus-cli-"));
  const write = (name: string, value: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  providersPath = write("providers.json", [
    { id: "openai", shape: "openai", baseUrl: "https://api.openai.com/v1" },
    { id: "google", shape: "gemini" },
  ]);
  modelsPath = write("models.json", [
    {
      id: "gpt",
      provider: "openai",
      model: "gpt-5",
      cost: { inputPerMTok: 5, outputPerMTok: 15 },
      quality: 0.9,
    },
    {
      id: "flash",
      provider: "google",
      model: "gemini-flash",
      cost: { inputPerMTok: 0.3, outputPerMTok: 1.2 },
      quality: 0.6,
    },
  ]);
  emptyModelsPath = write("empty-models.json", []);
  requestPath = write("request.json", { messages: [{ role: "user", content: "Route this please." }] });
  tracePath = write("trace.json", {
    request: "req_1",
    strategy: "cost-first",
    attempts: [
      { model: "gpt", provider: "openai", shape: "openai", outcome: "success", breakerState: "closed" },
    ],
    winner: { model: "gpt", provider: "openai" },
  });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("meta commands", () => {
  it("prints help and version", async () => {
    const help = capture();
    expect(await run(["--help"], help.io)).toBe(0);
    expect(help.out.join("\n")).toContain("caduceus <command>");
    const version = capture();
    expect(await run(["--version"], version.io)).toBe(0);
    expect(version.out.join("\n")).toContain("1.0.0");
  });

  it("returns 2 for an unknown command", async () => {
    const io = capture();
    expect(await run(["frobnicate"], io.io)).toBe(2);
  });
});

describe("providers command", () => {
  it("lists the pool", async () => {
    const io = capture();
    expect(await run(["providers", "--providers", providersPath, "--models", modelsPath], io.io)).toBe(0);
    expect(io.out.join("\n")).toContain("providers (2)");
    expect(io.out.join("\n")).toContain("gpt -> openai/gpt-5");
  });

  it("requires the roster flags", async () => {
    const io = capture();
    expect(await run(["providers"], io.io)).toBe(2);
  });
});

describe("plan command", () => {
  it("shows the strategy ordering and forecast", async () => {
    const io = capture();
    expect(
      await run(
        [
          "plan",
          requestPath,
          "--providers",
          providersPath,
          "--models",
          modelsPath,
          "--strategy",
          "quality-first",
        ],
        io.io,
      ),
    ).toBe(0);
    expect(io.out.join("\n")).toContain("strategy quality-first");
    expect(io.out.join("\n")).toContain("1. gpt");
  });

  it("emits json", async () => {
    const io = capture();
    expect(
      await run(["plan", requestPath, "--providers", providersPath, "--models", modelsPath, "--json"], io.io),
    ).toBe(0);
    expect(JSON.parse(io.out.join("\n")).strategy).toBe("cost-then-quality");
  });

  it("requires the request positional", async () => {
    const io = capture();
    expect(await run(["plan", "--providers", providersPath, "--models", modelsPath], io.io)).toBe(2);
  });
});

describe("route command", () => {
  it("requires --mock", async () => {
    const io = capture();
    expect(
      await run(["route", requestPath, "--providers", providersPath, "--models", modelsPath], io.io),
    ).toBe(2);
  });

  it("routes offline and writes the trace", async () => {
    const outPath = join(dir, "out.json");
    const io = capture();
    const code = await run(
      [
        "route",
        requestPath,
        "--providers",
        providersPath,
        "--models",
        modelsPath,
        "--mock",
        "--out",
        outPath,
        "--strategy",
        "quality-first",
      ],
      io.io,
    );
    expect(code).toBe(0);
    expect(io.out.join("\n")).toContain("winner gpt");
    expect(existsSync(outPath)).toBe(true);
    expect(JSON.parse(readFileSync(outPath, "utf8")).winner.model).toBe("gpt");
  });

  it("rejects an unknown strategy with exit 2", async () => {
    const io = capture();
    expect(
      await run(
        [
          "route",
          requestPath,
          "--providers",
          providersPath,
          "--models",
          modelsPath,
          "--mock",
          "--strategy",
          "nope",
        ],
        io.io,
      ),
    ).toBe(2);
  });

  it("returns 30 when the budget is exceeded", async () => {
    const io = capture();
    const code = await run(
      [
        "route",
        requestPath,
        "--providers",
        providersPath,
        "--models",
        modelsPath,
        "--mock",
        "--only",
        "gpt",
        "--budget",
        "0",
      ],
      io.io,
    );
    expect(code).toBe(30);
  });

  it("returns 21 when there is no route", async () => {
    const io = capture();
    const code = await run(
      ["route", requestPath, "--providers", providersPath, "--models", emptyModelsPath, "--mock"],
      io.io,
    );
    expect(code).toBe(21);
  });
});

describe("trace command", () => {
  it("renders dot, mermaid, and json", async () => {
    const dot = capture();
    expect(await run(["trace", tracePath], dot.io)).toBe(0);
    expect(dot.out.join("\n")).toContain("digraph caduceus_route");
    const mermaid = capture();
    expect(await run(["trace", tracePath, "--format", "mermaid"], mermaid.io)).toBe(0);
    expect(mermaid.out.join("\n")).toContain("flowchart LR");
    const json = capture();
    expect(await run(["trace", tracePath, "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n")).strategy).toBe("cost-first");
  });

  it("rejects an unknown format", async () => {
    const io = capture();
    expect(await run(["trace", tracePath, "--format", "svg"], io.io)).toBe(2);
  });
});
