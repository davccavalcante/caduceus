# Security Policy

`@takk/caduceus` is a stable (1.0.0) library that normalizes and routes requests
across heterogeneous model providers over an injectable dispatch, with per-model
circuit breakers, explicit USD budgets, and an auditable route trace. We take
security reports seriously and aim to acknowledge each one within two business days.

## Supported versions

Each published version follows strict SemVer (see [`SPEC.md`](./SPEC.md) and
[`.github/RELEASING.md`](./.github/RELEASING.md)). Only the latest minor of the
current major receives security patches; an older major receives critical-CVE
fixes for 6 months after the next major lands.

| Package | Supported |
|---|---|
| `@takk/caduceus` | `1.0.x` (current `latest` dist-tag) |

## Reporting a vulnerability

**Please do not file public GitHub issues for security problems.** Send reports
to **davcavalcante@proton.me** (preferred) or **say@takk.ag** (Takk relay),
with the subject line beginning `[SECURITY]`.

Include, at minimum:

- Affected version (`npm ls @takk/caduceus`).
- Reproduction steps or a minimal proof-of-concept.
- Impact assessment (what an attacker can achieve).
- Any suggested mitigation.

If your report involves a vulnerability in a third-party peer dependency, please
also link the upstream advisory (CVE, GHSA, etc.) so we can coordinate the
disclosure.

PGP / signed reports are welcome but not required. If you need an out-of-band
channel, ask in the first message and we will propose one.

## Response process

1. Acknowledgement within **2 business days**.
2. Triage and severity assignment within **7 days**.
3. Fix targeted for the next release; critical issues ship as an out-of-band
   patch on the affected minor.
4. Coordinated disclosure: the reporter is credited in the changelog and
   advisory unless they request anonymity.

## Threat model in scope

Findings in any of the following are in scope:

- **Budget integrity.** Any way to make the router dispatch a call that breaches
  the configured USD ceiling without raising `BUDGET_EXCEEDED`, any path that lets
  a non-finite cost or forecast slip past the guard, or any accounting error that
  under-reports a route's cost in the trace or the total.
- **Trace integrity.** Any way to make `verifyTraceSeal` return `true` for a trace
  that was altered after sealing, or any way to defeat the SHA-256 sealing. The
  seal is an integrity seal, not a signature: it proves a trace was not altered
  after sealing, not who produced it, and that boundary is documented, not a
  vulnerability.
- **Codec safety.** Any malformed provider response, stream frame, or tool-call
  payload that bypasses the codec validation and yields prototype pollution, an
  unbounded loop, or a crash, rather than a typed error or a skipped frame.
- **Tool and adapter input.** Any way to make the `caduceus_route` tool or
  `parseRouteToolInput` register a provider, swap the injected dispatch, or
  otherwise mutate the host-fixed pool from model-supplied input, or any malformed
  tool input that bypasses validation and yields prototype pollution or an
  unbounded route.
- **Loaders.** Path traversal or any way to make the JSON loaders in
  `@takk/caduceus/node` read outside the path you pass them, or any malicious
  provider-roster, model-roster, request, or trace file that bypasses the loader
  validation and yields a malformed descriptor, prototype pollution, or corrupted
  routing state.
- **Numeric integrity.** Any way to drive a numerically invalid cost, forecast, or
  budget (NaN or Infinity) past the typed guards in the budget arithmetic or the
  cost pricing.
- **Supply chain.** Tarball contamination, compromised npm scope, or a published
  artifact whose provenance attestation does not match the source commit.

## Out of scope

- The security or correctness of the provider or model behind the injected
  dispatch. Caduceus never speaks a provider API; you inject the transport, and
  the safety of that endpoint and its credentials is your concern.
- The content of model outputs. Caduceus routes to black-box models; it does not
  sanitize, validate, or defend against adversarial content the underlying models
  produce. Prompt-injection resistance is a provider and application concern.
- The quality of the providers, models, or strategy you configure. A poor pool or
  ordering produces a poor route; that is a usage concern, not a vulnerability.
- Exposure caused by a misconfiguration that removes the budget ceiling or sets it
  too high for your spend tolerance. The ceiling is yours to set.
- Theoretical attacks against the cryptographic primitive used for the trace seal
  (SHA-256) and the Web Crypto implementation of the host runtime; report those
  upstream.

## Supply-chain assurances

- **Zero required runtime dependencies.** The attack surface from transitive
  dependencies is eliminated. Every `@takk` sibling is an optional peer
  dependency you install explicitly.
- **Node-free core.** The core never speaks a provider API, and the trace seal
  uses the Web Crypto API (`globalThis.crypto.subtle`) rather than `node:crypto`.
  Only the optional `@takk/caduceus/node` entry touches the Node standard library,
  for the bundled `fetch` dispatch and the loaders, which only read the files you
  point them at.
- **Provenance.** Every release is published with `npm publish --provenance`
  (SLSA attestation by GitHub Actions). Verify with
  `npm view @takk/caduceus@<version> --json | jq .dist.attestations`.
- **Lockfile committed.** `pnpm-lock.yaml` is tracked in git for reproducible
  installs.
