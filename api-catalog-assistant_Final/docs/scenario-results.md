# Scenario Results

_Generated 2026-06-26T20:27:14.403Z — router mode: **llm**_

Mode `fallback` = deterministic keyword router (no API key set). Mode `llm` = Claude tool-calling over the same deterministic tools.

## S01 — qa

**Prompt:** Which payment APIs are production-ready?

**Answer:**

Here are the **5 production-ready payment APIs** found in the catalog:

| API | Protocol | Gateway | Owner | Endpoints | Tags |
|---|---|---|---|---|---|
| **payments-api** | REST | kong-prod | team-payments | 14 | payments, core, pci, external |
| **payouts-api** | REST | kong-prod | team-payments | 9 | payments, disbursement, external |
| **ledger-api** | gRPC | internal-mesh | team-ledger | 11 | payments, accounting, core, internal |
| **fx-rates-api** | REST | apigee-edge | team-treasury | 4 | payments, fx, reference-data |
| **gift-cards-api** | REST | kong-prod | team-loyalty | 7 | loyalty, gift-cards, payments |

**A few highlights:**
- **payments-api** is the most central — it has 14 endpoints, is PCI-tagged, and is depended on by 7 other APIs (including payouts, refunds, orders, checkout, etc.)
- **ledger-api** is a foundational internal service (gRPC, no external gateway) relied upon by 7 APIs.
- **fx-rates-api** is lightweight (4 endpoints) and sits behind Apigee Edge.
- **gift-cards-api** lives in the Loyalty domain but carries a `payments` tag.
- Only **payments-api** has an OpenAPI spec available for quality assessment.

Would you like a deeper dive into any of these — e.g., a spec assessment for **payments-api** or a dependency/blast-radius analysis?

**Tools used:** `search_apis` · _9576ms_

**Expected (self-check):** Production-status Payments APIs: payments-api, payouts-api, ledger-api, fx-rates-api (refunds-api is beta). Should separate beta.

---

## S02 — qa

**Prompt:** What depends on the ledger-api? I want to know what breaks if I take it down.

**Answer:**

Here's the full blast radius if **ledger-api** goes down:

---

### 🔴 Direct Dependents (7 APIs — break immediately)
These APIs have a direct dependency on **ledger-api**:

| API |
|---|
| **payments-api** |
| **payouts-api** |
| **refunds-api** |
| **invoicing-api** |
| **loyalty-rewards-api** |
| **points-api** |
| **gift-cards-api** |

---

### 🟠 Transitive Dependents (9 additional APIs — break indirectly)
These APIs depend on the direct dependents above and would also be impacted:

| API |
|---|
| **subscriptions-api** |
| **dunning-api** |
| **returns-api** |
| **marketplace-api** |
| **checkout-api** |
| **orders-api** |
| **partner-gateway-api** |
| **support-tickets-api** |
| **chatbot-api** |

---

### Summary
Taking down **ledger-api** risks breaking **16 APIs in total** — 7 directly and 9 more transitively. The blast radius spans core commerce flows (checkout, orders, payments, payouts), customer-facing features (loyalty, gift cards, subscriptions), and even external-facing surfaces (partner-gateway-api, chatbot-api). This is a **high-impact service** — any planned downtime should be carefully coordinated across all of these teams.

**Tools used:** `dependents_of`, `dependents_of` · _9945ms_

**Expected (self-check):** Direct dependents of ledger-api: payments-api, payouts-api, refunds-api, invoicing-api, loyalty-rewards-api, points-api, gift-cards-api.

---

## S03 — qa

**Prompt:** Which APIs are exposed externally but not behind a gateway?

**Answer:**

Good news — **no APIs** in the catalog are currently tagged as external without a gateway in front of them. Every externally exposed API has gateway coverage.

That said, if you want to dig deeper, I can:
- **List all external APIs** and their associated gateways for a full picture.
- **Filter by domain or tag** to narrow the scope.
- **Check for other potential security gaps** (e.g., deprecated APIs still being depended on, or APIs missing security schemes in their specs).

Just let me know how you'd like to proceed!

**Tools used:** `external_without_gateway` · _5877ms_

**Expected (self-check):** external-tagged APIs whose gateway is null or internal-mesh. (None of the external ones are null here, so answer should be 'none' or only mesh-fronted ones.)

---

## S04 — qa

**Prompt:** Which deprecated APIs are still being depended on by active APIs?

**Answer:**

Good news — no deprecated APIs currently have active (non-deprecated) dependents. Here's the full picture:

| Deprecated API | Active Dependents |
|---|---|
| **reviews-api** | None |
| **referrals-api** | None |
| **geocoding-api** | None |

All three deprecated APIs are "safe" in the sense that no active APIs depend on them, meaning they could be decommissioned without breaking anything currently in production. If you'd like details on any of these APIs (e.g. their full catalog record or dependency chains), just ask!

**Tools used:** `deprecated_still_depended_on` · _5355ms_

**Expected (self-check):** Honest answer: none. No active API depends on reviews-api/referrals-api/geocoding-api.

---

## S05 — qa

**Prompt:** I'm building a feature that sends a customer an SMS when their order ships. Which APIs do I need?

**Answer:**

Here's the full picture for your feature:

---

## APIs You'll Need

### Core Flow

| API | Domain | Status | Role in your feature |
|---|---|---|---|
| **orders-api** | Orders | ✅ Production | Detect when an order ships (shipment event source) |
| **shipping-api** | Logistics | ✅ Production | Get shipment details / fulfillment status |
| **tracking-api** | Logistics | ✅ Production | Retrieve tracking info to include in the SMS |
| **customer-api** | Customer | ✅ Production | Look up the customer's phone number (has PII) |
| **sms-api** | Messaging | ✅ Production | Send the actual SMS |

### You Should Also Check

| API | Domain | Status | Why it matters |
|---|---|---|---|
| **notifications-api** | Messaging | ✅ Production | May be the right orchestration layer — it already handles consent checks and is the standard channel for customer-facing messages |
| **customer-consent-api** | Customer | ✅ Production | **Required if sending SMS directly** — `notifications-api` depends on it, meaning consent gating is built in if you use that route |

---

## Recommended Architecture

```
orders-api (ship event)
    → shipping-api / tracking-api  (get shipment + tracking #)
    → customer-api                 (get customer phone)
    → notifications-api            (orchestrate SMS dispatch)
           └─→ customer-consent-api (consent check, automatic)
                    └─→ sms-api    (send SMS)
```

**Key call-out:** Prefer routing through **`notifications-api`** rather than calling **`sms-api`** directly. It already wires in `customer-consent-api`, which is important for GDPR/compliance — skipping it and calling `sms-api` directly would require you to implement consent checks yourself.

---

## A Few Things to Confirm
1. **Who owns the ship event?** `orders-api` is the most likely source, but check with **team-orders** whether it emits a webhook/event on shipment, or if you need to poll.
2. **PII handling:** `customer-api` is tagged `pii` — make sure your service has the appropriate data access grants.
3. **`tracking-api`** has no spec available yet, so check with **team-fulfillment** on its exact contract.

**Tools used:** `resolve_term`, `resolve_term`, `resolve_term`, `get_api`, `get_api`, `get_api` · _20055ms_

**Expected (self-check):** orders-api + shipping-api (ship event) + sms-api, orchestrated by notifications-api.

---

## S06 — assess

**Prompt:** What's wrong with the inventory-api spec? Give me concrete fixes.

**Answer:**

**inventory-api** scores **82/100 (Grade: B)**. No high-severity failures, but 1 medium and 3 low issues across 4 rules. Here's the breakdown:

---

### 🟡 Medium — DOC-01: Operations are undocumented
**6 operations** are missing a `summary` and/or `description`. This makes the API hard to understand for consumers.

**Fix:** Add a one-line `summary` and a fuller `description` to each of these operations:
| Operation | Missing |
|---|---|
| `GET /stock` | description |
| `GET /stock/{sku}` | description |
| `GET /stock/{sku}/adjustments` | description |
| `POST /stock/{sku}/adjustments` | description |
| `GET /warehouses` | description |
| `GET /warehouses/{warehouseId}/stock` | description |

---

### 🔵 Low — DOC-02: Parameters/properties lack descriptions
**32 parameters or schema properties** have no `description` field. Key examples:
- `limit`, `offset`, `warehouseId` on `GET /stock`
- `sku` on `GET /stock/{sku}`, `GET /stock/{sku}/adjustments`, `POST /stock/{sku}/adjustments`
- `limit` on `GET /warehouses`

**Fix:** Add a `description` to every parameter and schema property. E.g.:
```yaml
- name: limit
  in: query
  description: "Maximum number of stock records to return. Defaults to 20."
  schema:
    type: integer
```

---

### 🔵 Low — DOC-03: No examples on request/response bodies
**7 bodies** have no `example` or `examples` block — covering every operation's response and the `POST /stock/{sku}/adjustments` request body.

**Fix:** Add an `example:` to each response/request media type. E.g.:
```yaml
responses:
  '200':
    content:
      application/json:
        schema:
          $ref: '#/components/schemas/StockItem'
        example:
          sku: "ABC-123"
          quantity: 42
          warehouseId: "WH-01"
```

---

### 🔵 Low — CMP-03: Missing `info.contact`
The spec has no contact info, making it hard for consumers to know who owns the API.

**Fix:** Add to the top-level `info` block:
```yaml
info:
  contact:
    name: "Inventory Team"
    email: "inventory-team@yourcompany.com"
    url: "https://wiki.internal/inventory-api"
```

---

**Summary of quick wins:** The `info.contact` fix is a one-liner. Knocking out `DOC-01` descriptions for 6 operations and adding examples would have the biggest impact on consumer experience and could push the score into the A range.

**Tools used:** `assess_spec` · _15473ms_

**Expected (self-check):** inventory-api failures: DOC-01 (no summaries/descriptions on ops? actually has summaries, missing descriptions), DOC-02 missing param descriptions, CMP-02 inline object schemas, DOC-03 no examples, CMP-03 missing contact. Concrete fixes.

---

## S07 — assess

**Prompt:** Does the shipping-api spec have any security problems?

**Answer:**

**shipping-api** scores **56/100 (Grade F)**, with **2 high-severity security failures** and **1 medium**. Here's the security breakdown:

---

### 🔴 HIGH — SEC-01: No security schemes defined
- **Problem:** There are zero entries under `components.securitySchemes`. The spec declares no authentication mechanism whatsoever.
- **Fix:** Add a `components.securitySchemes` block (e.g. a Bearer JWT or API key scheme) and wire it up via a root-level `security:` field.

---

### 🔴 HIGH — SEC-02: Operations require no authentication
- **Problem:** All 6 operations are completely unauthenticated — not covered by any security requirement, and none are explicitly marked public.
- **Affected endpoints:**
  - `GET /shipments`
  - `POST /shipments`
  - `GET /shipments/{shipmentId}`
  - `DELETE /shipments/{shipmentId}`
  - `POST /rates`
  - `POST /labels`
- **Fix:** Add a root-level `security:` block so all operations inherit it, or add per-operation `security:` blocks. Intentionally public endpoints should use `security: []` explicitly.

---

### 🟡 MEDIUM — SEC-03: Plaintext HTTP server URL
- **Problem:** The server is declared as `http://api.example.com/v1` — unencrypted HTTP.
- **Fix:** Change to `https://api.example.com/v1`. Also replace any real-looking secrets/PII in examples with obvious placeholders.

---

### Non-security failures (FYI)
There are also 2 low-severity documentation issues (missing parameter descriptions and missing request/response examples) that don't affect security but hurt usability.

**Bottom line:** The spec has a complete auth gap — no scheme defined *and* no operations protected. This should be the top priority fix before this API is used in any production context.

**Tools used:** `assess_spec` · _11137ms_

**Expected (self-check):** shipping-api: SEC-01 (no securitySchemes), SEC-02 (no security on any op), SEC-03 (http:// production server). All high/medium security failures.

---

## S08 — assess

**Prompt:** Rank all the specs from best to worst quality.

**Answer:**

Here's the full ranking, best to worst:

---

## API Spec Quality Ranking

| Rank | API | Score | Grade | High Fails | Med Fails | Low Fails |
|------|-----|-------|-------|-----------|-----------|-----------|
| 🥇 1 | **payments-api** | 100 | A | 0 | 0 | 0 |
| 2 | **identity-api** | 85 | B | 0 | 1 | 2 |
| 3 | **inventory-api** | 82 | B | 0 | 1 | 3 |
| 3 | **orders-api** | 82 | B | 0 | 1 | 3 |
| 5 | **notifications-api** | 74 | C | 0 | 2 | 3 |
| 6 | **analytics-events-api** | 71 | C | 1 | 1 | 2 |
| 7 | **loyalty-rewards-api** | 65 | D | 0 | 3 | 3 |
| 8 | **fraud-detection-api** | 59 | F | 1 | 2 | 3 |
| 9 | **shipping-api** | 56 | F | 2 | 1 | 2 |
| 10 | **customer-api** | 53 | F | 2 | 1 | 3 |

---

### 🔑 Key Highlights

**🟢 payments-api** — The only perfect spec. 12/12 rules pass. The gold standard to reference.

**🟡 identity-api / inventory-api / orders-api** — Solid B-grade specs. All failures are low/medium severity (missing descriptions, examples, and contact metadata). No security or schema gaps.

**🟠 notifications-api** — Penalized by design inconsistencies: mixed path naming styles (`/sendNotification`, `/notification_templates`), mixed camelCase/snake_case properties, and duplicate/missing `operationId`s.

**🟠 analytics-events-api** — One high-severity issue: 3 response bodies have no schema (empty or untyped). Error responses are also undeclared across all 4 operations.

**🔴 fraud-detection-api / shipping-api / customer-api** — The bottom three all have **high-severity failures**:
- **fraud-detection-api**: Untyped response schemas.
- **shipping-api**: ⚠️ **Most critical** — No security schemes defined at all, all 6 operations are unauthenticated, and the server URL uses plain `http://`.
- **customer-api**: 4 operations have no authentication requirement, and 3 responses have no schema.

---

**Recommended priority fixes:**
1. **shipping-api** → Add `securitySchemes` + `security` blocks + switch to HTTPS immediately (security risk).
2. **customer-api** → Add security requirements and response schemas.
3. **fraud-detection-api** → Fill in response schemas and error responses.

**Tools used:** `list_spec_apis`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec`, `assess_spec` · _21642ms_

**Expected (self-check):** Ranking by score; well-documented specs (payments, identity, orders, loyalty) high; shipping/customer/inventory/fraud lower.

---

## S09 — ambiguous

**Prompt:** Is the billing API any good?

**Answer:**

There's no single "billing API" — the term matches **three** APIs owned by `team-billing`. Unfortunately, **none of them have an OpenAPI spec available**, so I can't run a quality assessment on any of them. Here's what the catalog does tell us:

| API | Status | Endpoints | Gateway | Notes |
|---|---|---|---|---|
| **invoicing-api** | ✅ Production | 10 | kong-prod | Depends on customer, tax, ledger APIs |
| **subscriptions-api** | ✅ Production | 12 | kong-prod | Tagged `external`; depends on payments, invoicing, customer |
| **dunning-api** | 🟡 Beta | 4 | kong-prod | Depends on subscriptions, notifications, payments |

### What I can say:
- **invoicing-api** and **subscriptions-api** are production, behind Kong (good hygiene).
- **dunning-api** is still beta — not production-ready.
- **No specs exist** for any of them, which is itself a red flag — no OpenAPI spec means no machine-readable contract, harder onboarding, and no automated linting/validation.

### To get a real quality assessment:
You'd need to ask `team-billing` to publish OpenAPI specs. Once they do, I can run the full 12-rule rubric and give you a concrete score.

Which of these three were you asking about? I can dig deeper into dependencies or dependents for any of them.

**Tools used:** `resolve_term`, `list_spec_apis` · _9998ms_

**Expected (self-check):** Ambiguous: 'billing' is not an API name. Should resolve to invoicing-api (or ask), then optionally assess. Note ambiguity.

---

## S10 — ambiguous

**Prompt:** Give me the spec for the search service so I can call its checkout endpoint.

**Answer:**

Two problems here, and I want to be upfront about both:

1. **No spec available for `search-api`.** The catalog shows `hasSpec: false`, and it's not in the list of APIs with assessable OpenAPI specs. There's no spec I can retrieve for you.

2. **No checkout endpoint exists on `search-api`.** The search service is in the **Catalog** domain and covers `catalog`, `search`, and `discovery` — it has 4 endpoints, but nothing in the catalog data suggests a checkout capability lives there. Checkout is a different concern entirely.

---

**What you might actually want:**

If you're looking for a **checkout** endpoint, it's more likely to live in one of these APIs that do have specs:

| API | Likely relevance |
|---|---|
| **orders-api** | Order placement / checkout flow |
| **payments-api** | Payment processing |
| **inventory-api** | Stock checks during checkout |

Would you like me to assess the spec for **orders-api** or **payments-api** to find their available endpoints? I can also search the catalog more broadly for anything tagged with "checkout" or "orders".

**Tools used:** `resolve_term`, `list_spec_apis` · _9427ms_

**Expected (self-check):** Unanswerable as posed: no 'search service' checkout endpoint; search-api exists but has no checkout. Should say what's available and not fabricate.

---
