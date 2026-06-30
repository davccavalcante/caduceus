// The node-free core, re-exported verbatim for edge runtimes and the browser. Everything here uses only the Web
// platform (the trace seal uses the Web Crypto API, not node:crypto; the fetch dispatch lives in `./node`), so it
// imports unchanged in Cloudflare Workers, Vercel Edge, Bun, Deno, and the browser. Pair it with a dispatch built
// on the runtime's own fetch. For disk-backed loaders and the bundled fetch dispatch use `@takk/caduceus/node`.

export * from "../index.js";
