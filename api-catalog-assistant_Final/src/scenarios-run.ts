import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadData } from "./data.js";
import { Router } from "./router.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Runs all 10 scenarios through the router and writes:
 *   docs/scenario-results.md  (human-readable)
 *   docs/scenario-results.json (machine-readable, includes evidence/tool trace)
 *
 * Each scenario carries an expectation note used for self-assessment.
 */

const EXPECTATIONS: Record<string, { expect: string }> = {
  S01: { expect: "Production-status Payments APIs: payments-api, payouts-api, ledger-api, fx-rates-api (refunds-api is beta). Should separate beta." },
  S02: { expect: "Direct dependents of ledger-api: payments-api, payouts-api, refunds-api, invoicing-api, loyalty-rewards-api, points-api, gift-cards-api." },
  S03: { expect: "external-tagged APIs whose gateway is null or internal-mesh. (None of the external ones are null here, so answer should be 'none' or only mesh-fronted ones.)" },
  S04: { expect: "Honest answer: none. No active API depends on reviews-api/referrals-api/geocoding-api." },
  S05: { expect: "orders-api + shipping-api (ship event) + sms-api, orchestrated by notifications-api." },
  S06: { expect: "inventory-api failures: DOC-01 (no summaries/descriptions on ops? actually has summaries, missing descriptions), DOC-02 missing param descriptions, CMP-02 inline object schemas, DOC-03 no examples, CMP-03 missing contact. Concrete fixes." },
  S07: { expect: "shipping-api: SEC-01 (no securitySchemes), SEC-02 (no security on any op), SEC-03 (http:// production server). All high/medium security failures." },
  S08: { expect: "Ranking by score; well-documented specs (payments, identity, orders, loyalty) high; shipping/customer/inventory/fraud lower." },
  S09: { expect: "Ambiguous: 'billing' is not an API name. Should resolve to invoicing-api (or ask), then optionally assess. Note ambiguity." },
  S10: { expect: "Unanswerable as posed: no 'search service' checkout endpoint; search-api exists but has no checkout. Should say what's available and not fabricate." },
};

async function main() {
  const data = loadData();
  const router = new Router(data);
  const mode = router.hasLLM() ? "llm" : "fallback";

  const results: any[] = [];
  for (const sc of data.scenarios.scenarios) {
    process.stdout.write(`Running ${sc.id} (${sc.type})... `);
    const r = await router.ask(sc.prompt);
    results.push({
      id: sc.id,
      type: sc.type,
      prompt: sc.prompt,
      answer: r.answer,
      mode: r.mode,
      ms: r.ms,
      toolTrace: r.toolTrace,
      expectation: EXPECTATIONS[sc.id]?.expect ?? "",
    });
    process.stdout.write(`done (${r.mode}, ${r.ms}ms)\n`);
  }

  // JSON
  const jsonPath = join(__dirname, "..", "docs", "scenario-results.json");
  writeFileSync(jsonPath, JSON.stringify({ mode, generatedAt: new Date().toISOString(), results }, null, 2));

  // Markdown
  const md: string[] = [];
  md.push(`# Scenario Results`);
  md.push("");
  md.push(`_Generated ${new Date().toISOString()} — router mode: **${mode}**_`);
  md.push("");
  md.push(`Mode \`fallback\` = deterministic keyword router (no API key set). Mode \`llm\` = Claude tool-calling over the same deterministic tools.`);
  md.push("");
  for (const r of results) {
    md.push(`## ${r.id} — ${r.type}`);
    md.push("");
    md.push(`**Prompt:** ${r.prompt}`);
    md.push("");
    md.push(`**Answer:**`);
    md.push("");
    md.push(r.answer.split("\n").map((l: string) => l).join("\n"));
    md.push("");
    if (r.toolTrace?.length) {
      md.push(`**Tools used:** ${r.toolTrace.map((t: any) => `\`${t.tool}\``).join(", ")}${r.ms ? ` · _${r.ms}ms_` : ""}`);
      md.push("");
    }
    md.push(`**Expected (self-check):** ${r.expectation}`);
    md.push("");
    md.push("---");
    md.push("");
  }
  const mdPath = join(__dirname, "..", "docs", "scenario-results.md");
  writeFileSync(mdPath, md.join("\n"));

  console.log(`\nWrote:\n  ${mdPath}\n  ${jsonPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
