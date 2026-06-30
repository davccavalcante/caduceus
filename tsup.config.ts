import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "transport/index": "src/transport/index.ts",
    "provider/index": "src/provider/index.ts",
    "codec/index": "src/codec/index.ts",
    "strategy/index": "src/strategy/index.ts",
    "breaker/index": "src/breaker/index.ts",
    "budget/index": "src/budget/index.ts",
    "trace/index": "src/trace/index.ts",
    "adapter/index": "src/adapter/index.ts",
    "node/index": "src/node/index.ts",
    "edge/index": "src/edge/index.ts",
    "cli/index": "src/cli/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: false,
  splitting: false,
  treeshake: true,
  minify: false,
  platform: "neutral",
  target: "es2023",
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
