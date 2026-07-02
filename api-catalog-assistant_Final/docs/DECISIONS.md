# Decision Log

What I built, what I weighed against it, and why I landed here. Where a decision was
validated (or complicated) by the live runs, I say so with the actual evidence.

## 1. Architecture: the LLM routes, deterministic code answers

**Decision.** The model never sees the raw catalog and is never asked to compute
anything. It picks which structured tool to call; tested TypeScript computes the
result; the model narrates. There are nine tools (search, both directions of the
dependency graph, external-without-gateway, deprecated-still-used, term resolution,
facets, spec assessment).

**Alternatives I considered.**

- **Dump the catalog into the prompt and let the model answer.** Simplest, but the
  model would have to do graph traversals and weighted scoring from memory — exactly
  where LLMs hallucinate, and not reproducible. Rejected.
- **Pure RAG over embeddings.** Good for "find me something like X," wrong for "what
  *exactly* depends on ledger-api" or "score this spec," which are precise computations
  over structured data, not similarity search. Retrieval also returns top-k, not a
  guaranteed-complete set of dependents. I keep embeddings in mind as a future
  *resolver* (see scaling plan), not the answer engine. Rejected as the core.
- **Chosen: tool-calling over a deterministic engine.** Accuracy and auditability win.

**How it held up live.** Across the 10 scenarios the model selected sensible tools
every time — `dependents_of` for blast radius (S02), `external_without_gateway` for
S03, eleven `assess_spec` calls to build the full ranking (S08). The tool traces are
in `docs/scenario-results.json`. Two scenarios are worth calling out as wins:

- **S05** ("SMS when an order ships") — the model used `resolve_term`/`get_api` to
  discover `customer-consent-api`, a real catalog API that `notifications-api` depends
  on, and flagged the GDPR/PII consent implication. That dependency is genuinely in
  the catalog (`notifications-api → customer-consent-api`), so the answer is both
  correct and more useful than the obvious "orders + sms" answer.
- **S10** — after I improved `resolve_term` (see §4), the model correctly found that
  `search-api` exists but has no checkout endpoint and no spec, and redirected to
  orders/payments instead of inventing anything.

## 2. The linter is deterministic, not an LLM grader

**Decision.** All 12 rubric rules are code that parses the OpenAPI document and checks
structural facts. Scoring is a fixed weighted formula (high 5 / medium 3 / low 1).

**Why.** Quality scores must be identical run to run and must cite exact locations. An
LLM grader drifts and can't reliably point at "the duplicate operationId on
`POST /notification_templates`." The rules are mechanical, so code is both more
accurate and cheaper. In the live run the model's role on S06/S07/S08 was purely to
phrase the linter's findings — the numbers come from `assess_spec`, which is why the
ranking is byte-identical whether or not the LLM is involved.

**Calibration evidence.** The resulting spread is meaningful, not random:
`payments-api` 100/A (clean), the documentation-only specs cluster at 71–85/B–C, and
the three specs with high-severity failures (`fraud-detection-api`, `shipping-api`,
`customer-api`) fall to 53–59/F. That matches a human reading of the specs.

## 3. Three-tier graceful degradation

**Decision.** Live LLM → (on any API error) deterministic engine + a one-line note →
(no key at all) deterministic engine. The server always starts and always answers.

**Why, and a real example.** During development the first key I was given had a zero
credit balance. Instead of crashing, the system returned the correct deterministic
answer plus *"the language model was unavailable — credit balance too low — so this
answer came from the deterministic engine."* That is the behaviour you want in front
of a developer: never a blank error, always a grounded answer.

## 4. Fixing the term resolver after watching it fail

**Decision (made mid-build).** The first version of `resolve_term` lowercased the whole
input string and matched it as one blob. On S10's full sentence ("…the search service
so I can call its checkout endpoint") that matched nothing, and the model concluded no
search service existed — but `search-api` is in the catalog.

**Fix.** `resolve_term` now tokenizes the input, drops stopwords, and scores each API
by how many query tokens it hits. After the change, S10 surfaces `search-api` and the
answer is correct. This is logged here because it's a genuine instance of using the
live runs to find and fix a real bug, rather than asserting the system was perfect.

## 5. Documented interpretation choices

Several scenario terms are ambiguous; I made explicit, visible choices:

- **"Production-ready" = normalized status `production`.** Beta items are listed
  separately, not silently folded in.
- **"Behind a gateway"** = fronted by a real *edge* gateway (`kong-prod`,
  `apigee-edge`, `legacy-esb`). The internal service mesh (`internal-mesh`) and `null`
  do not count. Each `external_without_gateway` result carries a `reason` so the
  heuristic is transparent.
- **"What breaks if X goes down"** returns both direct dependents and the full
  transitive blast radius (S02 reports 7 direct, 16 total for `ledger-api`).
- **Status casing** is normalized once in `data.ts`, so the miscased `"Production"`
  entry needs no special handling downstream.

## 6. Honesty over helpfulness

**Decision.** When the true answer is "none" (S03, S04) or the request references
something that doesn't exist (S10), the system says so. The system prompt forbids
naming any API that didn't appear in a tool result, and forbids inventing
dependencies. The deterministic fallback enforces the same.

**Why it matters.** A catalog assistant that fabricates a dependency or an endpoint is
worse than no assistant. Getting the negative cases right is the feature.

## 7. UI as a trust surface

**Decision.** The UI is a single static page styled as a developer control panel:
a chat console where every answer shows the tools it used, a "grounded by N tool calls"
line, and an expandable raw-evidence panel; an assessment view with a score gauge and
per-rule findings; and a clickable ranking table.

**Why.** For this kind of tool, _showing the work_ is what earns trust. A reviewer can
expand any answer and see the exact tool inputs and returned data, which makes the
"grounded, not hallucinated" claim checkable rather than asserted.

## 8. Tech choices

- **Fastify + tsx** — kept from the provided starter; no build step.
- **`yaml`** for specs, with manual `$ref` resolution so rule checks are precise.
- **`@anthropic-ai/sdk`** native tool-calling; multi-turn tool loop bounded at 6 turns.
- **Conversation memory** — the last 8 turns are passed back so follow-ups
  ("what about the beta ones?") work in the LLM path.
- **Zero-dependency UI** with a ~40-line markdown renderer, so model answers render as
  tables/bold/headings without pulling in a framework.
