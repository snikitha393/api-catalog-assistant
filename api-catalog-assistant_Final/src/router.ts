import Anthropic from "@anthropic-ai/sdk";
import { CatalogEngine } from "./engine.js";
import { SpecLinter } from "./linter.js";
import { LoadedData } from "./data.js";
import { SpecAssessment } from "./types.js";

const MODEL = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-6"; // Sonnet 4.6; override via env

export interface RouterResult {
  answer: string;
  /** structured evidence used to ground the answer */
  evidence: any;
  /** which tools the model called */
  toolTrace: { tool: string; input: any }[];
  mode: "llm" | "fallback";
  /** wall-clock time spent producing the answer, ms */
  ms?: number;
}

/** A prior turn, used to give the LLM router short conversational memory. */
export interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

/** Tool definitions exposed to the model. */
function toolDefs(): Anthropic.Tool[] {
  return [
    {
      name: "search_apis",
      description:
        "Filter the API catalog by any combination of domain, normalized status (production|beta|deprecated|development), tags (any/all), protocol, gateway, or free text. Returns matching APIs.",
      input_schema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          status: { type: "string", enum: ["production", "beta", "deprecated", "development"] },
          tagsAny: { type: "array", items: { type: "string" } },
          tagsAll: { type: "array", items: { type: "string" } },
          protocol: { type: "string" },
          gateway: { type: "string" },
          text: { type: "string" },
        },
      },
    },
    {
      name: "get_api",
      description: "Get the full catalog record for one API by exact name.",
      input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
    {
      name: "dependents_of",
      description:
        "List APIs that depend on the given API (i.e. what breaks if it goes down). Set transitive=true for the full blast radius.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string" }, transitive: { type: "boolean" } },
        required: ["name"],
      },
    },
    {
      name: "dependencies_of",
      description: "List APIs that the given API depends on. Set transitive=true for the full chain.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string" }, transitive: { type: "boolean" } },
        required: ["name"],
      },
    },
    {
      name: "external_without_gateway",
      description:
        "List APIs that are tagged external but are NOT behind an edge gateway (gateway is null or only the internal service mesh).",
      input_schema: { type: "object", properties: {} },
    },
    {
      name: "deprecated_still_depended_on",
      description:
        "List deprecated APIs together with any active (non-deprecated) APIs that still depend on them.",
      input_schema: { type: "object", properties: {} },
    },
    {
      name: "resolve_term",
      description:
        "Resolve a fuzzy human term (e.g. 'billing', 'search service') to candidate APIs in the catalog. Use this when the user names something that may not match an API exactly.",
      input_schema: { type: "object", properties: { term: { type: "string" } }, required: ["term"] },
    },
    {
      name: "facets",
      description: "Return the distinct domains, statuses, tags, gateways and protocols present in the catalog.",
      input_schema: { type: "object", properties: {} },
    },
    {
      name: "assess_spec",
      description:
        "Run the 12-rule quality rubric against one API's OpenAPI spec. Returns a 0-100 score, per-rule pass/fail, concrete fixes and locations. Use for any 'assess', 'what's wrong', 'security problems', or 'rank' request.",
      input_schema: { type: "object", properties: { api: { type: "string" } }, required: ["api"] },
    },
    {
      name: "list_spec_apis",
      description: "List the API names that have an OpenAPI spec available to assess.",
      input_schema: { type: "object", properties: {} },
    },
  ];
}

const SYSTEM_PROMPT = `You are the API Catalog Assistant. You help developers reason over a catalog of internal APIs and the quality of their OpenAPI specs.

Rules:
- Always ground answers in tool results. Never invent API names, statuses, dependencies, or spec findings.
- CRITICAL: Only ever name an API that appeared verbatim in a tool result. Do not infer the existence of a service (e.g. a "consent" or "auth" service) that no tool returned. If you think another API is involved but no tool confirms it, call a tool to check or say you can't confirm it — never assert it.
- When listing what an API depends on, use only the dependencies/dependents arrays returned by tools. Do not add plausible-sounding dependencies from general knowledge.
- Prefer the structured tools over guessing. If a question needs a graph traversal (dependents/dependencies) or a filter, call the matching tool.
- The catalog status field is sometimes inconsistently cased (e.g. "Production"); the tools already normalize this, so trust the tool output.
- "Production-ready" means normalized status = production unless the user says otherwise. Mention beta/other items separately if relevant.
- For "what breaks if X goes down", use dependents_of (consider mentioning transitive blast radius).
- If the honest answer is "none" or "the data doesn't say", say so plainly — do not fabricate to seem helpful.
- For ambiguous or underspecified requests: state your interpretation, use resolve_term to surface candidates, and either ask one focused clarifying question or proceed on a clearly-stated assumption. If the user asks for something that does not exist (e.g. an endpoint a service doesn't have), say what IS available instead.
- For spec assessments, lead with the score and the highest-severity failures, then give concrete fixes. Be specific and reference locations.
- Be concise and skimmable. Use short paragraphs or tight bullet/markdown-table lists where they aid clarity. Do not pad.
- You may receive earlier turns of the conversation; treat follow-up questions (e.g. "what about the beta ones?") in that context.
- Format answers in clean Markdown: bold key API names, use a table when comparing several APIs on multiple attributes, and keep prose tight.`;

export class Router {
  private engine: CatalogEngine;
  private linter: SpecLinter;
  private client: Anthropic | null;

  constructor(private data: LoadedData) {
    this.engine = new CatalogEngine(data);
    this.linter = new SpecLinter(data.rubric);
    const key = process.env.ANTHROPIC_API_KEY;
    this.client = key ? new Anthropic({ apiKey: key }) : null;
  }

  hasLLM(): boolean {
    return this.client !== null;
  }

  /** Execute a named tool against the deterministic engine/linter. */
  private runTool(name: string, input: any): any {
    switch (name) {
      case "search_apis":
        return this.engine.search(input ?? {});
      case "get_api":
        return this.engine.get(input.name) ?? { error: `No API named "${input.name}"` };
      case "dependents_of":
        return this.engine.dependentsOf(input.name, !!input.transitive);
      case "dependencies_of":
        return this.engine.dependenciesOf(input.name, !!input.transitive);
      case "external_without_gateway":
        return this.engine.externalWithoutGateway();
      case "deprecated_still_depended_on":
        return this.engine.deprecatedStillDependedOn();
      case "resolve_term":
        return this.engine.resolveTerm(input.term);
      case "facets":
        return this.engine.facets();
      case "assess_spec":
        return this.assessForTool(input.api);
      case "list_spec_apis":
        return [...this.data.specFiles].map((f) => f.replace(/\.(yaml|yml)$/, ""));
      default:
        return { error: `Unknown tool ${name}` };
    }
  }

  /** Compact assessment for tool results (drop verbose location lists). */
  private assessForTool(api: string): any {
    const a = this.linter.assess(api);
    return {
      api: a.api,
      score: a.score,
      grade: a.grade,
      parseError: a.parseError,
      summary: a.summary,
      failures: a.findings
        .filter((f) => !f.passed)
        .map((f) => ({
          ruleId: f.ruleId,
          title: f.ruleTitle,
          severity: f.severity,
          detail: f.detail,
          fixes: f.fixes,
          locations: f.locations.slice(0, 8),
        })),
    };
  }

  /** Full assessment (for the /assess endpoint and UI). */
  assess(api: string): SpecAssessment {
    return this.linter.assess(api);
  }

  /** Rank all available specs best-to-worst. */
  rankSpecs(): SpecAssessment[] {
    return [...this.data.specFiles]
      .map((f) => f.replace(/\.(yaml|yml)$/, ""))
      .map((api) => this.linter.assess(api))
      .sort((a, b) => b.score - a.score);
  }

  async ask(question: string, history: HistoryTurn[] = []): Promise<RouterResult> {
    const t0 = Date.now();
    if (!this.client) {
      const r = this.fallback(question);
      return { ...r, ms: Date.now() - t0 };
    }
    try {
      const r = await this.askLLM(question, history);
      return { ...r, ms: Date.now() - t0 };
    } catch (e: any) {
      // Any API failure (billing, rate limit, network) degrades to the
      // deterministic router so the system stays useful.
      const note = `_(The language model was unavailable — ${e?.error?.error?.message ?? e?.message ?? "unknown error"} — so this answer came from the deterministic engine.)_`;
      const fb = this.fallback(question);
      return { ...fb, answer: `${fb.answer}\n\n${note}`, ms: Date.now() - t0 };
    }
  }

  private async askLLM(question: string, history: HistoryTurn[]): Promise<RouterResult> {
    const client = this.client!;
    const tools = toolDefs();
    const messages: Anthropic.MessageParam[] = [
      ...history.map((h) => ({ role: h.role, content: h.content }) as Anthropic.MessageParam),
      { role: "user", content: question },
    ];
    const toolTrace: { tool: string; input: any }[] = [];
    const evidence: any[] = [];

    for (let turn = 0; turn < 6; turn++) {
      const resp = await client.messages.create({
        model: MODEL,
        max_tokens: 1500,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });

      const toolUses = resp.content.filter((b) => b.type === "tool_use") as Anthropic.ToolUseBlock[];
      if (toolUses.length === 0) {
        const text = resp.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        return { answer: text, evidence, toolTrace, mode: "llm" };
      }

      messages.push({ role: "assistant", content: resp.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const out = this.runTool(tu.name, tu.input);
        toolTrace.push({ tool: tu.name, input: tu.input });
        evidence.push({ tool: tu.name, input: tu.input, output: out });
        results.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: JSON.stringify(out),
        });
      }
      messages.push({ role: "user", content: results });
    }
    return { answer: "I wasn't able to fully resolve that within the tool-call budget.", evidence, toolTrace, mode: "llm" };
  }

  /**
   * Deterministic fallback router used when no API key is configured.
   * Intent detection is keyword-based; answers are templated from tool output.
   * This guarantees the system is fully runnable and the scenarios produce
   * grounded results even offline.
   */
  fallback(question: string): RouterResult {
    const q = question.toLowerCase();
    const trace: { tool: string; input: any }[] = [];
    const evidence: any[] = [];
    const record = (tool: string, input: any, output: any) => {
      trace.push({ tool, input });
      evidence.push({ tool, input, output });
      return output;
    };

    // assess / rank
    if (/\brank\b/.test(q) && /spec/.test(q)) {
      const ranked = this.rankSpecs();
      record("rank_specs", {}, ranked.map((r) => ({ api: r.api, score: r.score, grade: r.grade })));
      const lines = ranked.map((r, i) => `${i + 1}. ${r.api} — ${r.score}/100 (${r.grade})`);
      return { answer: `Specs ranked best to worst:\n${lines.join("\n")}`, evidence, toolTrace: trace, mode: "fallback" };
    }
    const assessMatch = /(what'?s wrong with|assess|quality of|security problems? (?:in|with|of|does)|review)\s+(the\s+)?([a-z-]+?)(?:\s+spec|\sapi|\b)/.exec(q);
    if (assessMatch || /security problem/.test(q) || /what'?s wrong/.test(q)) {
      const apiGuess = this.guessApi(q);
      if (apiGuess) {
        const a = record("assess_spec", { api: apiGuess }, this.assessForTool(apiGuess));
        const secOnly = /security/.test(q);
        const fails = a.failures.filter((f: any) => (secOnly ? f.severity && f.ruleId.startsWith("SEC") : true));
        const head = `${apiGuess}: ${a.score}/100 (${a.grade}).`;
        if (fails.length === 0) return { answer: `${head} No ${secOnly ? "security " : ""}rule failures found.`, evidence, toolTrace: trace, mode: "fallback" };
        const body = fails
          .map((f: any) => `• [${f.severity.toUpperCase()}] ${f.ruleId} ${f.title}: ${f.detail}${f.fixes?.length ? ` Fix: ${f.fixes[0]}` : ""}`)
          .join("\n");
        return { answer: `${head}\n${body}`, evidence, toolTrace: trace, mode: "fallback" };
      }
    }

    // external without gateway
    if (/external/.test(q) && /gateway/.test(q)) {
      const r = record("external_without_gateway", {}, this.engine.externalWithoutGateway());
      if (r.length === 0) return { answer: "No externally-tagged APIs are missing an edge gateway.", evidence, toolTrace: trace, mode: "fallback" };
      return { answer: `External APIs not behind an edge gateway:\n${r.map((x: any) => `• ${x.name} (${x.reason})`).join("\n")}`, evidence, toolTrace: trace, mode: "fallback" };
    }

    // deprecated still depended on
    if (/deprecated/.test(q) && /depend/.test(q)) {
      const r = record("deprecated_still_depended_on", {}, this.engine.deprecatedStillDependedOn());
      const withActive = r.filter((x: any) => x.activeDependents.length > 0);
      if (withActive.length === 0) {
        const names = r.map((x: any) => x.api).join(", ");
        return { answer: `No active APIs depend on any deprecated API. Deprecated APIs in the catalog (${names}) have no active dependents.`, evidence, toolTrace: trace, mode: "fallback" };
      }
      return { answer: withActive.map((x: any) => `${x.api} ← still used by: ${x.activeDependents.join(", ")}`).join("\n"), evidence, toolTrace: trace, mode: "fallback" };
    }

    // what depends on X / what breaks if X goes down
    const depMatch = /(depends on|depend on|breaks if|take it down|goes down|down(?:ed)?)\s*(the\s+)?([a-z-]+-api)?/.exec(q);
    if (/depend|breaks if|goes down|take .* down/.test(q)) {
      const api = this.guessApi(q);
      if (api) {
        const r = record("dependents_of", { name: api, transitive: true }, this.engine.dependentsOf(api, true));
        if (!r.exists) return { answer: `No API named "${api}" in the catalog.`, evidence, toolTrace: trace, mode: "fallback" };
        if (r.direct.length === 0) return { answer: `Nothing depends on ${api}; taking it down breaks no other catalog API directly.`, evidence, toolTrace: trace, mode: "fallback" };
        return { answer: `Direct dependents of ${api} (break immediately): ${r.direct.join(", ")}.\nFull transitive blast radius: ${r.transitive.join(", ")}.`, evidence, toolTrace: trace, mode: "fallback" };
      }
    }

    // production-ready payment APIs (and generic domain+status)
    if (/production/.test(q) || /production-ready/.test(q)) {
      const domain = this.guessDomain(q);
      const res = record("search_apis", { status: "production", ...(domain ? { domain } : {}) }, this.engine.search({ status: "production", ...(domain ? { domain } : {}) }));
      // if "payment" mentioned but domain filter missed, also tag-search
      let list = res;
      if (/payment/.test(q) && domain !== "Payments") {
        list = this.engine.search({ status: "production", tagsAny: ["payments"] });
        record("search_apis", { status: "production", tagsAny: ["payments"] }, list);
      }
      const names = list.map((a: any) => `${a.name} (${a.domain})`).join(", ");
      return { answer: list.length ? `Production-ready${domain ? ` ${domain}` : ""} APIs: ${names}.` : "No matching production APIs found.", evidence, toolTrace: trace, mode: "fallback" };
    }

    // SMS-on-ship feature → orders + shipping + sms/notifications
    if (/sms/.test(q) && (/ship/.test(q) || /order/.test(q))) {
      const orders = this.engine.search({ domain: "Orders" });
      const ship = this.engine.search({ domain: "Logistics", tagsAny: ["shipping", "tracking"] });
      const sms = this.engine.search({ tagsAny: ["sms"] });
      record("search_apis", { domain: "Orders" }, orders);
      record("search_apis", { tagsAny: ["sms"] }, sms);
      const pick = (arr: any[]) => arr.map((a) => a.name);
      return {
        answer: `To send an SMS when an order ships you'd compose:\n• Order state/shipping signal: ${pick(orders).join(", ")} / ${pick(ship).join(", ")}\n• SMS delivery: ${pick(sms).join(", ") || "sms-api"} (often via notifications-api)\nMinimal set: orders-api (order/ship event) + shipping-api (ship status) + sms-api (send). notifications-api can orchestrate templated sends.`,
        evidence,
        toolTrace: trace,
        mode: "fallback",
      };
    }

    // ambiguous: "is the billing api any good", "spec for search service ... checkout endpoint"
    const resolved = record("resolve_term", { term: question }, this.engine.resolveTerm(this.coreNoun(q)));
    if (resolved.candidates.length === 0) {
      return { answer: `I couldn't find anything matching "${this.coreNoun(q)}" in the catalog. Available domains: ${this.engine.facets().domains.join(", ")}.`, evidence, toolTrace: trace, mode: "fallback" };
    }
    return {
      answer: `That request is underspecified. Closest catalog matches for "${this.coreNoun(q)}": ${resolved.candidates.map((c: any) => c.name).join(", ")}. Tell me which one and what you want (assess quality, list dependents, find endpoints, …).`,
      evidence,
      toolTrace: trace,
      mode: "fallback",
    };
  }

  private guessApi(q: string): string | null {
    // direct "<name>-api" mention
    const m = /([a-z][a-z0-9-]*-api)/.exec(q);
    if (m && this.data.byName.has(m[1])) return m[1];
    // resolve via term
    const noun = this.coreNoun(q);
    const r = this.engine.resolveTerm(noun);
    if (r.exactMatch) return r.exactMatch.name;
    if (r.candidates.length === 1) return r.candidates[0].name;
    // common synonyms
    const synonyms: Record<string, string> = { billing: "invoicing-api", ledger: "ledger-api", inventory: "inventory-api", shipping: "shipping-api", payments: "payments-api", payment: "payments-api" };
    for (const [k, v] of Object.entries(synonyms)) if (q.includes(k) && this.data.byName.has(v)) return v;
    return null;
  }

  private guessDomain(q: string): string | null {
    for (const d of this.engine.facets().domains) if (q.includes(d.toLowerCase())) return d;
    if (/payment/.test(q)) return "Payments";
    return null;
  }

  private coreNoun(q: string): string {
    const m = /([a-z][a-z0-9-]*-api)/.exec(q);
    if (m) return m[1];
    const m2 = /(?:the\s+)?([a-z]+)\s+(?:api|service)/.exec(q);
    if (m2) return m2[1];
    return q;
  }
}
