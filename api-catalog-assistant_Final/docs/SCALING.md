# Scaling Plan

From 60 APIs / 10 specs to **thousands of APIs and hundreds of specs** — what changes
architecturally versus what just needs bigger plumbing.

The core design scales well for one structural reason: **the model's context never
grows with the catalog.** It only ever sees small tool inputs and outputs, never the
whole catalog, so per-question LLM cost stays roughly flat as the catalog grows. The
work at scale is making the tools fast and the entity-resolution layer smart.

A grounding fact from the live runs: a single question made 1–11 tool calls and took
5–22s, dominated by serial LLM round-trips (S08 made eleven `assess_spec` calls). That
tells you exactly where to spend effort first: caching assessments and parallelizing
independent tool calls.

## 1. Data layer: in-memory JSON → indexed store

**Today.** Catalog and specs are loaded into memory on boot; filters are linear scans;
specs are re-parsed on every assessment.

**At scale.**

- Move the catalog into Postgres (plenty for thousands of APIs). Store the dependency
  graph as an edge table indexed in both directions; use recursive CTEs (or a graph DB
  like Neo4j) for transitive blast-radius queries.
- **Precompute the reverse-dependency graph** once and cache it; rebuild on catalog
  change via an event, not per request. (Today it's rebuilt on every boot — cheap at
  60, wasteful at 6,000.)
- Add an inverted index (OpenSearch, or a Postgres GIN index on tags/domain) so
  `search_apis` is sublinear instead of O(n).
- **Cache parsed specs and their assessments, keyed by spec content hash.** Re-run a
  spec's assessment only when its hash changes.

## 2. Spec assessment: on-demand → a pipeline (CI for specs)

**Today.** A spec is assessed when asked. The live S08 run re-assessed all 10 specs
serially to build the ranking — fine at 10, a problem at 300.

**At scale.** Treat quality as continuous integration for specs:

- On every spec publish (git push / registry upload), run the linter, store score +
  findings, emit an event. The catalog UI then reads cached scores instantly, and the
  ranking is a database sort, not 300 live assessments.
- Run it as a pre-merge gate so specs can't regress below a quality threshold.
- The rubric is already versioned (`rubric.json` has a `version`); re-scoring the whole
  corpus on a rubric change is a parallel batch job — assessments are independent, so
  this is embarrassingly parallel.

## 3. Entity resolution: add semantic retrieval as a resolver

This is the part the live runs proved is most fragile (see the resolver bug in the
failure analysis), and it's where scale hurts most.

**Today.** `resolve_term` does tokenized substring/tag matching — good for 60 APIs.

**At scale.** With thousands of APIs, fuzzy "the billing thing" → API resolution needs
semantic search:

- Embed each API's name/domain/tags/description (and spec summaries) into a vector
  index. `resolve_term` gains a semantic mode that returns ranked candidates.
- Crucially, embeddings only **narrow the candidate set**; the deterministic tools still
  compute the exact answer (dependents, score) over those candidates. Retrieval never
  replaces precise computation. This preserves accuracy while fixing recall on vague
  language — exactly the failure mode S10 exposed.

## 4. LLM cost and latency

**Today.** 5–22s per question, dominated by serial tool round-trips.

**At scale.**

- Context stays small regardless of catalog size, so per-question cost is roughly flat
  — the architecture's biggest advantage.
- **Parallelize independent tool calls** (the SDK supports multiple tool_use blocks per
  turn) — S08's eleven assessments could run concurrently.
- **Cache assessments hard** by content hash; a ranking becomes near-instant after the
  first pass.
- Cache answers to common questions keyed by (normalized question + catalog version).
- Use prompt caching for the static system prompt + tool definitions.
- Stream the answer so the user sees output immediately rather than after the full
  tool loop.

## 5. Serving and reliability

- Stateless server tier behind a load balancer; the DB/cache holds state, so scale
  horizontally.
- The three-tier degradation already gives a hard floor: if the model provider is down,
  catalog Q&A and all spec scoring keep working from cached/deterministic paths. (I saw
  this fire for real when a key had no credit — the system answered anyway.)
- Rate-limit and queue bulk spec-assessment jobs so a corpus re-lint doesn't starve
  interactive traffic.

## 6. Data freshness — the real bottleneck at scale

The technical scaling is the easy half. With thousands of APIs the binding constraint is
keeping the catalog *true*:

- Derive dependency edges from runtime telemetry (mesh traffic, traces) instead of
  hand-maintained arrays, and reconcile against the declared catalog — flag drift.
- Cross-validate each spec against its catalog entry (endpoint counts, protocol,
  security posture) and surface inconsistencies as findings.
- Attach freshness/confidence metadata to every answer, so a blast-radius result states
  how current its graph is.

## 7. What does not change

- The **linter** logic — per-spec and parallel; only scheduling changes.
- The **tool contract** between router and engine — swapping in a vector resolver or a
  DB-backed search is an implementation change behind the same tool interface; the
  router and the LLM prompt are untouched.
- The **honesty guarantees** — "say none when none, never fabricate" — are independent
  of scale.

---

### Summary

| Concern | 60 APIs (today) | Thousands of APIs |
|---|---|---|
| Catalog store | in-memory JSON | Postgres + indexes / graph DB |
| Dependency graph | rebuilt per boot | precomputed, cached, telemetry-derived |
| Search | linear scan | inverted index + vector resolver |
| Spec assessment | on-demand, serial | CI pipeline, cached by content hash, parallel |
| Term resolution | tokenized substring | semantic embeddings → deterministic compute |
| LLM context | tiny (tool I/O) | **still tiny** — flat per-question cost |
| Latency | 5–22s, serial tools | parallel tools + caching + streaming |
| Failure floor | deterministic fallback | same, plus cached results |
