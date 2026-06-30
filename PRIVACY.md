# Privacy Notice, Caduceus

This notice describes what data `@takk/caduceus` processes when you install and
run it. Caduceus is an npm library and CLI that runs entirely inside your own
process and infrastructure. The author (David C Cavalcante) hosts no service,
sees no traffic, and collects no telemetry.

Last updated: **2026-06-30**.

---

## 1. What Caduceus is, and isn't

Caduceus is a library you install and run in your own environment. There is **no
Caduceus cloud**, no account, no sign-up. The author does not host any endpoint
that your installation talks to. The Caduceus core itself makes **no outbound
network calls**: it is routing logic over an injectable dispatch. The only model
calls are the ones the dispatch **you** provide makes to the providers **you**
choose, and those are governed by each provider's own terms, not by Caduceus.

---

## 2. Data Caduceus processes (in your process)

### 2.1 Providers, models, and requests (in memory)

You register providers (an id, a wire shape, a base URL) and models (an id, a
provider, a model name, a cost profile) and call `complete(request)` or
`stream(request)`. Caduceus holds in process memory only the descriptors you
supply, the request you pass, and the route result it builds (the answer, the
attempts, the cost, the trace). It does not hold any provider credentials; those
live in the dispatch you inject, never in Caduceus.

### 2.2 What crosses the wire (via your dispatch)

The request you build is encoded and handed to **your** injected dispatch, which
sends it to **your** chosen providers. That traffic is yours: it flows from your
infrastructure to the endpoints you configured, under your keys. Caduceus neither
proxies nor observes it; it only receives the result your dispatch returns. The
bundled `createFetchDispatch` from `@takk/caduceus/node` runs in your process and
talks only to the base URLs you register.

### 2.3 In-memory state (default)

By default the transport's state, the registered pool and the circuit-breaker
counters, lives only in process memory and is discarded on exit. A route trace
is a plain object you may serialize at your discretion.

### 2.4 File loaders (only if you use the node entry)

If you use the loaders from `@takk/caduceus/node`, Caduceus reads the JSON files
you point it at: a provider roster, a model roster, a request, or a saved trace.
It writes a route result to disk only when you pass `--out` to the CLI. The files
hold only the rosters, the request, or the trace you chose to persist.

**No secrets.** The records Caduceus processes contain no API keys and no provider
credentials, because those live only in the dispatch you inject. A saved route
result contains the request text and the model output of that route; treat it
according to your own threat model, a typical project simply adds it to
`.gitignore`.

### 2.5 Trace seal (only if you enable it)

If you seal a trace with `sealTrace` from `@takk/caduceus/trace`, a SHA-256 digest
is computed over the canonical trace for tamper-evidence. Do not place secrets in
any value you trace. The seal is computed and verified locally; it is never
transmitted anywhere.

---

## 3. Data Caduceus does NOT collect

- **No telemetry to the author.** Caduceus makes zero outbound network calls to
  the author's infrastructure. Nothing leaves your process except the calls your
  own dispatch makes to your own providers.
- **No credentials.** Provider keys live in the dispatch you inject, never in
  Caduceus.
- **No analytics.** No usage statistics, no error reporting, no fingerprinting.
- **No third-party SDK that phones home.** Caduceus has zero required runtime
  dependencies. Every `@takk` sibling is an optional peer you install explicitly.

---

## 4. GDPR, LGPD, and EU AI Act posture

Caduceus runs on infrastructure you control, which is precisely the property that
lets it serve operators a closed, region-locked gateway cannot. It holds provider
and model descriptors, the request you pass, and the route results it builds, all
**your** data under **your** control. Any personal data inside a request is
governed by your own privacy program: Caduceus neither persists nor transmits it
beyond the call your dispatch makes to your provider.

For operators in scope of **GDPR**, **LGPD**, or the **EU AI Act**:

- **Sovereignty**: the routing runs in your process, on your infrastructure, with
  your keys; no third party sits in the middle of every call.
- **Minimisation**: Caduceus holds only what you register and what you route, and
  no credentials.
- **Right to erasure**: discard the in-memory state or delete the saved files to
  remove all retained state.
- **Portability**: a saved roster, request, and trace are plain JSON, portable by
  construction.

If a request you route contains personal data, that flow is governed by your own
privacy program and your providers' terms, not by Caduceus.

---

## 5. Security disclosure

See [`SECURITY.md`](./SECURITY.md) for vulnerability reports and the threat model.
The author can be reached at **davcavalcante@proton.me** (preferred) or
**say@takk.ag** (Takk relay) with the `[SECURITY]` prefix.

---

## 6. Children

Caduceus is developer infrastructure with no user-facing surface and no features
directed at children. It is not intended for direct use by children under 13.

---

## 7. Changes to this notice

This file is versioned in git alongside the code. Material changes are announced
in [`CHANGELOG.md`](./CHANGELOG.md) and in the next release notes on GitHub.

---

## 8. Contact

- General (author): **davcavalcante@proton.me**
- Takk relay: **say@takk.ag**
- LinkedIn: <https://linkedin.com/in/hellodav>
- Security: **davcavalcante@proton.me** (or **say@takk.ag**) with the
  `[SECURITY]` prefix (see [`SECURITY.md`](./SECURITY.md)).
