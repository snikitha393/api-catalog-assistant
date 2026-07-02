# Failure Analysis

Where the system breaks, why, and what I'd do about it. This is written from what I
actually observed running it — including a bug the live runs exposed and how I fixed
it — not a hypothetical list.

## 0. A real failure I hit and fixed: the term resolver

This is the most honest thing in this document, so it goes first.

**What happened.** The first `resolve_term` implementation lowercased the entire input
and matched it as a single string. On S10 — *"Give me the spec for the search service
so I can call its checkout endpoint"* — that matched nothing, so the live model
concluded there was no search service and said so. But `search-api` is in the catalog;
it simply has no checkout endpoint and no OpenAPI spec.

**Root cause.** Whole-string matching against API names/tags doesn't survive being
embedded in a sentence.

**Fix.** `resolve_term` now tokenizes, drops stopwords, and ranks APIs by how many query
tokens they hit. After the fix, S10 surfaces `search-api`, correctly notes the missing
endpoint and spec, and redirects to `orders-api`/`payments-api`. Re-verified live.

**Lesson that generalizes.** Fuzzy entity resolution is the single most failure-prone
hop in the pipeline; everything downstream is exact. At scale this is the part that
needs the most investment (semantic resolution — see the scaling plan).

## 1. The deterministic fallback is keyword-based and narrow

**Where it breaks.** With no API key, intent detection is regex/keyword matching tuned
to the question shapes in the 10 scenarios. Novel phrasings ("show me everything
team-payments owns", "newest beta API") fall through to a generic "resolve + ask"
branch and get a weaker answer than the LLM gives.

**Why.** I prioritized a guaranteed-runnable system and correctness on the scenarios
over a general NL parser with no model.

**What I'd do.** Treat the fallback as a floor, not the ceiling. Add a small intent
classifier (or a local model) and widen the tool-routing patterns. The tools already
generalize; only the offline routing is narrow.

## 2. Rubric rules are heuristics with hard edges

**Where it breaks.**

- **DES-02 (casing).** Any underscore flags a property as snake_case. A legitimately
  underscored domain term is a false positive, and a spec that is *consistently*
  snake_case is still flagged because the rubric defaults to camelCase.
- **SEC-03 (secrets/PII).** The scan is regex-based — it catches `sk-live-…`, AWS keys,
  bearer tokens, and SSN-shaped strings, but a novel secret format slips through, and a
  placeholder that merely looks like PII could false-positive. (The provided
  `customer-api` uses an explicit `[REDACTED_…]` placeholder, which correctly does
  **not** trip the scan — verified.)
- **CMP-02 (untyped object).** I treat `type: object` with no properties as an untyped
  placeholder, which is right for the planted `schema: {}` cases but would flag a
  deliberate open-ended map in some shapes.

**What I'd do.** Make thresholds configurable, add a "dominant convention" detector so a
consistently snake_case spec passes DES-02, and swap the secret regexes for a maintained
detector (gitleaks-style) with entropy scoring.

## 3. LLM narration can over-reach even when the data is right

**Where it breaks.** The numbers come from tools, but the prose is the model's. It can
phrase a finding more confidently than the data supports, or add framing the tools
didn't return. In the live runs the model added editorial flourishes (emoji headers,
"⚠️ Takeaway" sections). That's harmless here and arguably helpful, but it's the same
mechanism that could, on a different question, state an inference as a fact.

**Mitigations already in place.** The system prompt forbids naming any API not returned
by a tool and forbids inventing dependencies; the tool loop is bounded; every answer
ships its evidence so a reader can check it.

**What I'd add.** An assertion layer for answer types with a known shape (lists of API
names, scores): verify the narrated entities against the structured evidence before
returning, and regenerate on mismatch. This closes the gap between "grounded data" and
"grounded prose."

## 4. Specs are assessed in isolation — no cross-file consistency

**Where it breaks.** The linter never checks a spec against its catalog entry. A spec
could declare a different number of endpoints than the catalog's `endpoints` field, or
omit a dependency the catalog lists, and nothing flags it.

**What I'd do.** Add a reconciliation pass: compare endpoint counts, protocol, and
external/security posture between spec and catalog, and report drift as findings. High
value for a real catalog where the two sources rot apart.

## 5. The dependency graph trusts the catalog completely

**Where it breaks.** Blast-radius answers (S02) are only as correct as the
`dependencies` arrays. If those are stale or incomplete — common in real catalogs — the
system confidently under- or over-reports what breaks, with no freshness signal.

**What I'd do.** Surface `onboardedDate`/last-updated as a confidence cue and, where
possible, derive edges from runtime telemetry (service-mesh traffic, traces) and flag
where declared and observed edges disagree.

## 6. Latency in the LLM path

**Where it breaks.** Measured live, scenarios ran 5.4s–21.6s (avg ~11.8s). The slow ones
are multi-tool (S08 made 11 `assess_spec` calls serially; S05 made 6 calls). For an
interactive tool that's on the edge of acceptable.

**What I'd do.** Run independent tool calls in parallel, cache `assess_spec` results by
spec content hash (so a ranking is near-instant after the first run), and stream the
answer so the user sees tokens immediately. None of this changes the architecture.

## 7. Scale ceilings in the current build

**Where it breaks.** Everything is in memory and recomputed per request; specs are
re-parsed on each assessment. Fine for 60 APIs / 10 specs, not for thousands. See
`SCALING.md`.

## 8. What's verified-correct (the cases most likely to be gotten wrong)

These are the traps a naive system falls into; this one is clear on all of them, checked
in `docs/scenario-results.md`:

- **S03** — no external API lacks an edge gateway → answers "none", doesn't invent one.
- **S04** — no active API depends on a deprecated one → answers "none" and names the
  deprecated APIs for context.
- **S10** — `search-api` exists but has no checkout endpoint → says what's available and
  refuses to fabricate the endpoint.
