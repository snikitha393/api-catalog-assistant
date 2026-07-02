# API Catalog Assistant
## Author: Sai Nikitha Solipeta

A system that helps developers reason over an internal API catalog. It does three
things: answers natural-language questions about 60 APIs, assesses the quality of
OpenAPI specs against a 12-rule rubric, and handles ambiguous or unanswerable
requests without making things up.

The guiding idea is one sentence:

> **The language model decides _what to look up_; deterministic TypeScript computes
> _the answer_.**

Graph traversals (what breaks if X goes down), catalog filters, and rubric scoring
are all done by tested code exposed to the model as tools. The model picks tools and
narrates grounded results. This keeps answers accurate, reproducible, and auditable —
and it means the whole system runs even with no API key.

Every number in this README was measured from an actual run on this machine; the raw
output lives in [`docs/scenario-results.md`](docs/scenario-results.md) and
[`docs/scenario-results.json`](docs/scenario-results.json).

---

## Quick start

```bash
npm install

# Optional: enable the LLM router (Claude Sonnet 4.6). Without it, the system
# runs on its deterministic engine — fully functional, just less conversational.
export ANTHROPIC_API_KEY=sk-ant-...
export ANTHROPIC_MODEL=claude-sonnet-4-6   # optional; this is the default

npm start                  # → http://localhost:3000   (web UI + HTTP API)
npm run scenarios          # run all 10 scenarios → docs/scenario-results.{md,json}
./smoke-test.sh            # start server, run 14 HTTP checks, tear down
npm run typecheck          # tsc --noEmit
```

Open **http://localhost:3000** for the UI: an **Ask** console (chat with evidence
panels), an **Assess** view (score gauge + per-rule findings), and a **Rank** table.

> **No key, key out of credit, or network blip?** The router degrades to the
> deterministic engine and labels the answer accordingly, so the server never errors
> out. Three tiers: live LLM → deterministic engine + note → (no key) deterministic
> engine.

---

## What was actually verified

Run on 2026-06-26 with the LLM router live (Claude Sonnet 4.6).

**Smoke test — 14/14 HTTP checks pass** (`./smoke-test.sh`): health, all scenario
families, spec assessment, ranking, a 404 for a missing spec, catalog, and the UI.

**All 10 scenarios answered correctly via live tool-calling.** Tools the model chose,
and wall-clock latency, per scenario:

| Scenario | Type | Tools the model called | Latency |
|---|---|---|---|
| S01 | qa | `search_apis` | 9.6s |
| S02 | qa | `dependents_of` ×2 | 9.9s |
| S03 | qa | `external_without_gateway` | 5.9s |
| S04 | qa | `deprecated_still_depended_on` | 5.4s |
| S05 | qa | `resolve_term` ×3, `get_api` ×3 | 20.1s |
| S06 | assess | `assess_spec` | 15.5s |
| S07 | assess | `assess_spec` | 11.1s |
| S08 | assess | `list_spec_apis`, `assess_spec` ×10 | 21.6s |
| S09 | ambiguous | `resolve_term`, `list_spec_apis` | 10.0s |
| S10 | ambiguous | `resolve_term`, `list_spec_apis` | 9.4s |

The hard cases land correctly: **S03** and **S04** answer "none" instead of inventing
a result, and **S10** recognizes that `search-api` exists but has no checkout endpoint
and no spec, then redirects to `orders-api`/`payments-api` rather than fabricating.

**Spec ranking (deterministic, identical every run):**

| Rank | API | Score | Grade | High fails | Med | Low |
|---|---|---|---|---|---|---|
| 1 | payments-api | 100 | A | 0/3 | 0/5 | 0/4 |
| 2 | identity-api | 85 | B | 0/3 | 1/5 | 2/4 |
| 3 | inventory-api | 82 | B | 0/3 | 1/5 | 3/4 |
| 3 | orders-api | 82 | B | 0/3 | 1/5 | 3/4 |
| 5 | notifications-api | 74 | C | 0/3 | 2/5 | 3/4 |
| 6 | analytics-events-api | 71 | C | 1/3 | 1/5 | 2/4 |
| 7 | loyalty-rewards-api | 65 | D | 0/3 | 3/5 | 3/4 |
| 8 | fraud-detection-api | 59 | F | 1/3 | 2/5 | 3/4 |
| 9 | shipping-api | 56 | F | 2/3 | 1/5 | 2/4 |
| 10 | customer-api | 53 | F | 2/3 | 1/5 | 3/4 |

These scores are computed by the linter, not the model, so they are stable regardless
of LLM mode.

---

## How it works

```
                       ┌─────────────────────────────────────────┐
  Web UI / HTTP   ───▶ │ Fastify server (src/server.ts)           │
                       │  /api/chat  /api/assess  /api/rank  …     │
                       └───────────────┬─────────────────────────┘
                                       │
                          ┌────────────▼────────────┐
                          │ Router (src/router.ts)  │
                          │  LLM tool-calling   OR   │
                          │  deterministic keyword   │
                          │  fallback (+ memory)     │
                          └─────┬───────────────┬────┘
                                │               │
                 ┌──────────────▼──┐     ┌──────▼───────────────┐
                 │ CatalogEngine   │     │ SpecLinter           │
                 │ (engine.ts)     │     │ (linter.ts)          │
                 │  filters +       │     │  12 rubric rules,    │
                 │  graph traversal │     │  weighted 0–100 score│
                 └──────────────┬──┘     └──────┬───────────────┘
                                │               │
                          ┌─────▼───────────────▼─────┐
                          │ Normalized data (data.ts) │
                          │ catalog · rubric · specs  │
                          └────────────────────────────┘
```

### The nine tools the model can call

| Tool | What it computes |
|---|---|
| `search_apis` | filter by domain / status / tags / protocol / gateway / text |
| `get_api` | one API's full record |
| `dependents_of` | who breaks if this API goes down (direct + transitive) |
| `dependencies_of` | what this API needs (direct + transitive) |
| `external_without_gateway` | external-tagged APIs not behind an edge gateway |
| `deprecated_still_depended_on` | deprecated APIs with active dependents |
| `resolve_term` | fuzzy human term → candidate APIs (tokenized) |
| `facets` | distinct domains/statuses/tags/gateways/protocols |
| `assess_spec` / `list_spec_apis` | rubric assessment + which specs exist |

### Files

| File | Responsibility |
|---|---|
| `src/data.ts` | Load + normalize. Fixes the catalog's status-casing quirk (`"Production"` → `production`), builds reverse-dependency edges, flags external/gateway status. |
| `src/engine.ts` | Deterministic catalog queries and graph traversals. |
| `src/linter.ts` | All 12 rubric rules over parsed OpenAPI; weighted score + grade. |
| `src/router.ts` | LLM tool-calling (Sonnet 4.6) + conversation memory + deterministic fallback + error degradation. |
| `src/server.ts` | Fastify HTTP API + static UI. |
| `src/scenarios-run.ts` | Runs all 10 scenarios → `docs/`. |
| `public/index.html` | Single-page UI (chat, assess, rank) with a tiny markdown renderer. |
| `smoke-test.sh` | Self-contained HTTP test harness. |

---

## The scoring model

Each rubric rule has a severity weight: **high = 5, medium = 3, low = 1**. The score
is `round(earned / possible × 100)`, and the grade bands are A ≥ 90, B ≥ 80, C ≥ 70,
D ≥ 60, else F. A single high-severity miss (e.g. no security scheme) costs far more
than a low one (e.g. a missing description) — matching the rubric's intent. This is
why `shipping-api` (two high security failures) lands at 56/F while `inventory-api`
(only documentation gaps) holds 82/B.

---

## HTTP API

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | status, counts, LLM mode |
| POST | `/api/chat` | `{ message, history? }` → grounded answer + evidence + timing |
| GET | `/api/assess/:api` | full rubric assessment for one spec |
| GET | `/api/rank` | all specs ranked best→worst |
| GET | `/api/catalog` | normalized catalog |
| GET | `/api/facets` | distinct facet values |
| GET | `/api/specs` | API names that have a spec |

```bash
curl -s localhost:3000/api/chat -X POST -H 'content-type: application/json' \
  -d '{"message":"What breaks if I take down the ledger-api?"}'
```

---

## Deliverables

- **Working system** — this repo (`npm start`).
- **Scenario results** — [`docs/scenario-results.md`](docs/scenario-results.md) (+ `.json` with full tool traces). Regenerate with `npm run scenarios`.
- **Decision log** — [`docs/DECISIONS.md`](docs/DECISIONS.md).
- **Failure analysis** — [`docs/FAILURE-ANALYSIS.md`](docs/FAILURE-ANALYSIS.md).
- **Scaling plan** — [`docs/SCALING.md`](docs/SCALING.md).

---

## Data quirks the system handles

The catalog has intentional rough edges, all handled rather than special-cased:
one status is miscased (`"Production"`), two gateways are `null`, statuses span
production/beta/deprecated/development, and the specs carry planted defects —
duplicate `operationId`s (`notifications-api`, `loyalty-rewards-api`), snake/camel
property mixing (`points_spent` vs `pointsSpent`), a verb-in-path (`/sendNotification`),
a plaintext `http://` production server (`shipping-api`), missing security schemes,
and empty `schema: {}` placeholders. The failure analysis walks through how each is
treated.
