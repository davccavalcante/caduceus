#!/usr/bin/env node
// The executable shell for the Caduceus CLI. It wires the real process streams into the testable command logic and
// exits with the returned code, so signal and exit-code behavior is observable to CI. No top-level await, so the
// compiled CommonJS variant stays valid.

import { run } from "./commands.js";

run(process.argv.slice(2), {
  write: (line) => process.stdout.write(`${line}\n`),
  error: (line) => process.stderr.write(`${line}\n`),
}).then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`error: ${(error as Error).message ?? String(error)}\n`);
    process.exit(1);
  },
);
