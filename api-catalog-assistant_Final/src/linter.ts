import { parse as parseYaml } from "yaml";
import { Finding, Rubric, RubricRule, Severity, SpecAssessment } from "./types.js";
import { readSpecRaw, specPathForApi } from "./data.js";
import { basename } from "node:path";

const SEVERITY_WEIGHT: Record<Severity, number> = {
  high: 5,
  medium: 3,
  low: 1,
};

const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "options", "head", "trace"];

interface OperationCtx {
  path: string;
  method: string;
  op: any;
  /** path-level parameters merged with operation-level */
  parameters: any[];
}

/** Walk every operation in a parsed OpenAPI doc. */
function eachOperation(doc: any): OperationCtx[] {
  const out: OperationCtx[] = [];
  const paths = doc?.paths ?? {};
  for (const [path, item] of Object.entries<any>(paths)) {
    if (!item || typeof item !== "object") continue;
    const pathParams = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op || typeof op !== "object") continue;
      const opParams = Array.isArray(op.parameters) ? op.parameters : [];
      out.push({ path, method, op, parameters: [...pathParams, ...opParams] });
    }
  }
  return out;
}

/** Resolve a local $ref like '#/components/schemas/Foo' against the doc. */
function resolveRef(doc: any, ref: string): any {
  if (!ref?.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/");
  let cur = doc;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** Collect every schema object reachable under components.schemas (one level of $ref deref). */
function collectSchemaProps(doc: any): { schemaName: string; propName: string; prop: any }[] {
  const out: { schemaName: string; propName: string; prop: any }[] = [];
  const schemas = doc?.components?.schemas ?? {};
  for (const [schemaName, schema] of Object.entries<any>(schemas)) {
    const props = schema?.properties ?? {};
    for (const [propName, prop] of Object.entries<any>(props)) {
      out.push({ schemaName, propName, prop });
    }
  }
  return out;
}

function isMutating(method: string): boolean {
  return ["post", "put", "patch", "delete"].includes(method);
}

/** A 2xx response that semantically carries a body (not 204/205). */
function bodyBearing2xx(code: string): boolean {
  if (!/^2\d\d$/.test(code)) return false;
  return code !== "204" && code !== "205";
}

// ---- Individual rule checks. Each returns {passed, detail, fixes, locations}. ----

type RuleResult = { passed: boolean; detail: string; fixes: string[]; locations: string[] };

function checkDOC01(doc: any): RuleResult {
  const bad: string[] = [];
  for (const { path, method, op } of eachOperation(doc)) {
    const hasSummary = typeof op.summary === "string" && op.summary.trim().length > 0;
    const hasDesc = typeof op.description === "string" && op.description.trim().length > 0;
    if (!hasSummary || !hasDesc) {
      const missing = [!hasSummary && "summary", !hasDesc && "description"].filter(Boolean).join(" + ");
      bad.push(`${method.toUpperCase()} ${path} (missing ${missing})`);
    }
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} operation(s) lack a summary and/or description.` : "Every operation has a summary and description.",
    fixes: bad.length ? ["Add a one-line `summary` and a fuller `description` to each operation listed."] : [],
    locations: bad,
  };
}

function checkDOC02(doc: any): RuleResult {
  const bad: string[] = [];
  // parameters
  for (const { path, method, parameters } of eachOperation(doc)) {
    for (const p of parameters) {
      const param = p?.$ref ? resolveRef(doc, p.$ref) : p;
      if (!param) continue;
      const desc = typeof param.description === "string" && param.description.trim().length > 0;
      if (!desc) bad.push(`param "${param.name ?? "?"}" on ${method.toUpperCase()} ${path}`);
    }
  }
  // schema properties
  for (const { schemaName, propName, prop } of collectSchemaProps(doc)) {
    const desc = typeof prop?.description === "string" && prop.description.trim().length > 0;
    if (!desc) bad.push(`property ${schemaName}.${propName}`);
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} parameter(s)/property(ies) have no description.` : "All parameters and schema properties are described.",
    fixes: bad.length ? ["Add a `description` to each parameter and schema property listed."] : [],
    locations: bad.slice(0, 40),
  };
}

function checkDOC03(doc: any): RuleResult {
  const bad: string[] = [];
  const hasExample = (mediaObj: any): boolean => {
    if (!mediaObj || typeof mediaObj !== "object") return false;
    for (const ct of Object.values<any>(mediaObj)) {
      if (ct == null) continue;
      if (ct.example !== undefined || ct.examples !== undefined) return true;
      // example value declared on the schema counts
      const schema = ct.schema?.$ref ? resolveRef(doc, ct.schema.$ref) : ct.schema;
      if (schema?.example !== undefined) return true;
    }
    return false;
  };
  for (const { path, method, op } of eachOperation(doc)) {
    if (op.requestBody) {
      const rb = op.requestBody.$ref ? resolveRef(doc, op.requestBody.$ref) : op.requestBody;
      if (rb?.content && !hasExample(rb.content)) bad.push(`request body of ${method.toUpperCase()} ${path}`);
    }
    const responses = op.responses ?? {};
    for (const [code, resp] of Object.entries<any>(responses)) {
      if (!bodyBearing2xx(code)) continue;
      const r = resp?.$ref ? resolveRef(doc, resp.$ref) : resp;
      if (r?.content && !hasExample(r.content)) bad.push(`${code} response of ${method.toUpperCase()} ${path}`);
    }
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} request/response body(ies) provide no example.` : "Request and 2xx response bodies include examples.",
    fixes: bad.length ? ["Add an `example:` (or `examples:`) to the listed request/response media types."] : [],
    locations: bad.slice(0, 40),
  };
}

function checkSEC01(doc: any): RuleResult {
  const schemes = doc?.components?.securitySchemes ?? {};
  const count = Object.keys(schemes).length;
  return {
    passed: count > 0,
    detail: count > 0 ? `Declares ${count} security scheme(s).` : "No security schemes declared under components.securitySchemes.",
    fixes: count > 0 ? [] : ["Add `components.securitySchemes` (e.g. a bearer JWT or apiKey scheme) and reference it via `security`."],
    locations: [],
  };
}

function checkSEC02(doc: any): RuleResult {
  const globalSec = Array.isArray(doc?.security) ? doc.security : null;
  const bad: string[] = [];
  for (const { path, method, op } of eachOperation(doc)) {
    const opSec = op.security; // can be [] meaning explicitly public
    const covered =
      (Array.isArray(opSec) && opSec.length > 0) || // operation requires auth
      (opSec === undefined && Array.isArray(globalSec) && globalSec.length > 0); // inherits global
    const explicitlyPublic = Array.isArray(opSec) && opSec.length === 0;
    if (!covered && !explicitlyPublic) {
      bad.push(`${method.toUpperCase()} ${path}`);
    }
  }
  // If there is neither global security nor any scheme, everything is unprotected.
  return {
    passed: bad.length === 0,
    detail: bad.length
      ? `${bad.length} operation(s) are not covered by any security requirement and are not marked public.`
      : "Every operation is covered by a security requirement (or explicitly public).",
    fixes: bad.length
      ? [
          "Add a root-level `security:` requirement so all operations inherit it, or",
          "Add a per-operation `security:` block. For intentionally public endpoints, set `security: []` explicitly.",
        ]
      : [],
    locations: bad,
  };
}

function checkSEC03(doc: any, raw: string): RuleResult {
  const bad: string[] = [];
  const servers = Array.isArray(doc?.servers) ? doc.servers : [];
  for (const s of servers) {
    if (typeof s?.url === "string" && s.url.startsWith("http://")) {
      bad.push(`server URL is plaintext HTTP: ${s.url}`);
    }
  }
  // crude secret/PII scan over example values in the raw text
  const secretPatterns: { re: RegExp; label: string }[] = [
    { re: /\b(sk|pk)[-_](live|test)[-_][A-Za-z0-9]{8,}/g, label: "live-looking API key" },
    { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "AWS access key id" },
    { re: /authorization:\s*bearer\s+[A-Za-z0-9._-]{20,}/gi, label: "hard-coded bearer token" },
    { re: /\b\d{3}-\d{2}-\d{4}\b/g, label: "social-security-number-shaped value" },
  ];
  for (const { re, label } of secretPatterns) {
    if (re.test(raw)) bad.push(`possible ${label} in examples`);
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? bad.join("; ") : "All servers use HTTPS and examples contain no obvious secrets/PII.",
    fixes: bad.length
      ? [
          "Switch any `http://` server URL to `https://`.",
          "Replace real-looking secrets/PII in examples with obvious placeholders (e.g. \"REDACTED\", \"000-00-0000\").",
        ]
      : [],
    locations: bad,
  };
}

function checkDES01(doc: any): RuleResult {
  const bad: string[] = [];
  const paths = Object.keys(doc?.paths ?? {});
  const verbLike = /\/(get|create|update|delete|list|fetch|make|do)[A-Z]?[a-z]*/i;
  for (const p of paths) {
    const issues: string[] = [];
    if (p !== "/" && p.endsWith("/")) issues.push("trailing slash");
    if (verbLike.test(p)) issues.push("verb in path");
    // casing: each static segment should be lowercase-hyphenated
    for (const seg of p.split("/")) {
      if (!seg || seg.startsWith("{")) continue;
      if (/[A-Z]/.test(seg)) issues.push(`non-lowercase segment "${seg}"`);
      if (/_/.test(seg)) issues.push(`snake_case segment "${seg}"`);
    }
    if (issues.length) bad.push(`${p} (${[...new Set(issues)].join(", ")})`);
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} path(s) violate naming conventions.` : "Paths are lowercase, hyphenated, noun-based, no trailing slashes.",
    fixes: bad.length ? ["Rename paths to lowercase hyphenated plural nouns; move verbs into the HTTP method (e.g. POST /orders instead of /createOrder)."] : [],
    locations: bad,
  };
}

function checkDES02(doc: any): RuleResult {
  // detect mixed casing conventions across all schema property names
  const styles = { camel: 0, snake: 0, other: 0 };
  const offenders: string[] = [];
  const isCamel = (s: string) => /^[a-z][a-zA-Z0-9]*$/.test(s) && /[A-Z]/.test(s) || /^[a-z][a-z0-9]*$/.test(s);
  const isSnake = (s: string) => /_/.test(s) && /^[a-z0-9_]+$/.test(s);
  for (const { schemaName, propName } of collectSchemaProps(doc)) {
    if (isSnake(propName)) {
      styles.snake++;
      offenders.push(`${schemaName}.${propName} (snake_case)`);
    } else if (/^[a-z][a-zA-Z0-9]*$/.test(propName)) {
      styles.camel++;
    } else {
      styles.other++;
      offenders.push(`${schemaName}.${propName} (irregular)`);
    }
  }
  // Pass when there is a single dominant convention with no foreign-cased props.
  const mixed = styles.snake > 0 && styles.camel > 0;
  const passed = !mixed && styles.other === 0;
  return {
    passed,
    detail: passed
      ? "Schema property names use one consistent casing convention."
      : `Mixed property casing: ${styles.camel} camelCase, ${styles.snake} snake_case, ${styles.other} other.`,
    fixes: passed ? [] : ["Pick one convention (camelCase) and rename the offending properties listed."],
    locations: passed ? [] : offenders.slice(0, 40),
  };
}

function checkDES03(doc: any): RuleResult {
  const ids = new Map<string, string[]>(); // operationId -> locations
  const missing: string[] = [];
  for (const { path, method, op } of eachOperation(doc)) {
    const loc = `${method.toUpperCase()} ${path}`;
    if (!op.operationId || typeof op.operationId !== "string" || !op.operationId.trim()) {
      missing.push(loc);
    } else {
      const arr = ids.get(op.operationId) ?? [];
      arr.push(loc);
      ids.set(op.operationId, arr);
    }
  }
  const dupes = [...ids.entries()].filter(([, locs]) => locs.length > 1);
  const passed = missing.length === 0 && dupes.length === 0;
  const locations: string[] = [];
  missing.forEach((m) => locations.push(`${m} (missing operationId)`));
  dupes.forEach(([id, locs]) => locations.push(`operationId "${id}" reused by ${locs.join(" and ")}`));
  return {
    passed,
    detail: passed
      ? "Every operation has a unique operationId."
      : `${missing.length} operation(s) missing an operationId; ${dupes.length} duplicate operationId(s).`,
    fixes: passed ? [] : ["Give every operation a unique, descriptive operationId (e.g. listTemplates / createTemplate)."],
    locations,
  };
}

function checkCMP01(doc: any): RuleResult {
  const bad: string[] = [];
  for (const { path, method, op } of eachOperation(doc)) {
    const codes = Object.keys(op.responses ?? {});
    const has4xx = codes.some((c) => /^4\d\d$/.test(c));
    if (!has4xx) {
      bad.push(`${method.toUpperCase()} ${path} (no 4xx response)`);
      continue;
    }
    if (isMutating(method)) {
      // expect at least a client error; server error encouraged but we flag only when no error at all
      const hasErrorFamily = codes.some((c) => /^4\d\d$/.test(c) || /^5\d\d$/.test(c));
      if (!hasErrorFamily) bad.push(`${method.toUpperCase()} ${path} (mutating op without client/server error responses)`);
    }
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} operation(s) declare no relevant error response.` : "Operations declare appropriate error responses.",
    fixes: bad.length ? ["Document at least one 4xx (e.g. 400/401/404) per operation; add 409/422/5xx where relevant for mutations."] : [],
    locations: bad,
  };
}

function checkCMP02(doc: any): RuleResult {
  const bad: string[] = [];
  for (const { path, method, op } of eachOperation(doc)) {
    const responses = op.responses ?? {};
    for (const [code, resp] of Object.entries<any>(responses)) {
      if (!bodyBearing2xx(code)) continue;
      const r = resp?.$ref ? resolveRef(doc, resp.$ref) : resp;
      const content = r?.content;
      if (!content) {
        bad.push(`${method.toUpperCase()} ${path} → ${code} (no content/schema)`);
        continue;
      }
      let typed = false;
      for (const ct of Object.values<any>(content)) {
        const schema = ct?.schema;
        if (!schema) continue;
        // empty object placeholder `schema: {}` is not a real type
        if (schema.$ref) typed = true;
        else if (Object.keys(schema).length > 0 && !(schema.type === "object" && !schema.properties && !schema.additionalProperties)) typed = true;
      }
      if (!typed) bad.push(`${method.toUpperCase()} ${path} → ${code} (empty or untyped 'object' schema)`);
    }
  }
  return {
    passed: bad.length === 0,
    detail: bad.length ? `${bad.length} 2xx response(s) lack a concrete schema.` : "Every 2xx body references a concrete schema.",
    fixes: bad.length ? ["Reference a named schema via $ref (or define typed properties) for each listed response; remove `schema: {}` placeholders."] : [],
    locations: bad,
  };
}

function checkCMP03(doc: any): RuleResult {
  const info = doc?.info ?? {};
  const missing: string[] = [];
  if (!info.version) missing.push("info.version");
  if (!info.title) missing.push("info.title");
  if (!info.contact) missing.push("info.contact");
  if (!Array.isArray(doc?.servers) || doc.servers.length === 0) missing.push("servers[]");
  return {
    passed: missing.length === 0,
    detail: missing.length ? `Missing metadata: ${missing.join(", ")}.` : "info.title, info.version, info.contact and servers[] are all present.",
    fixes: missing.length ? [`Add the missing fields: ${missing.join(", ")}.`] : [],
    locations: missing,
  };
}

const RULE_IMPL: Record<string, (doc: any, raw: string) => RuleResult> = {
  "DOC-01": (d) => checkDOC01(d),
  "DOC-02": (d) => checkDOC02(d),
  "DOC-03": (d) => checkDOC03(d),
  "SEC-01": (d) => checkSEC01(d),
  "SEC-02": (d) => checkSEC02(d),
  "SEC-03": (d, raw) => checkSEC03(d, raw),
  "DES-01": (d) => checkDES01(d),
  "DES-02": (d) => checkDES02(d),
  "DES-03": (d) => checkDES03(d),
  "CMP-01": (d) => checkCMP01(d),
  "CMP-02": (d) => checkCMP02(d),
  "CMP-03": (d) => checkCMP03(d),
};

function gradeFor(score: number): string {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

export class SpecLinter {
  constructor(private rubric: Rubric) {}

  private allRules(): { rule: RubricRule; category: string }[] {
    const out: { rule: RubricRule; category: string }[] = [];
    for (const cat of this.rubric.categories) {
      for (const rule of cat.rules) out.push({ rule, category: cat.name });
    }
    return out;
  }

  assess(api: string): SpecAssessment {
    const raw = readSpecRaw(api);
    const specFile = specPathForApi(api) ? basename(specPathForApi(api)!) : `${api}.yaml`;
    const rules = this.allRules();

    if (raw == null) {
      return this.emptyAssessment(api, specFile, rules, `No spec file found for "${api}".`);
    }

    let doc: any;
    try {
      doc = parseYaml(raw);
    } catch (e: any) {
      return this.emptyAssessment(api, specFile, rules, `YAML parse error: ${e.message}`);
    }

    const findings: Finding[] = [];
    let earned = 0;
    let possible = 0;
    const summary = {
      high: { failed: 0, total: 0 },
      medium: { failed: 0, total: 0 },
      low: { failed: 0, total: 0 },
      passedRules: 0,
      totalRules: rules.length,
    };

    for (const { rule, category } of rules) {
      const impl = RULE_IMPL[rule.id];
      const w = SEVERITY_WEIGHT[rule.severity];
      possible += w;
      summary[rule.severity].total++;
      let result: RuleResult;
      if (!impl) {
        result = { passed: true, detail: "No checker implemented; treated as pass.", fixes: [], locations: [] };
      } else {
        result = impl(doc, raw);
      }
      if (result.passed) {
        earned += w;
        summary.passedRules++;
      } else {
        summary[rule.severity].failed++;
      }
      findings.push({
        ruleId: rule.id,
        ruleTitle: rule.title,
        category,
        severity: rule.severity,
        passed: result.passed,
        detail: result.detail,
        fixes: result.fixes,
        locations: result.locations,
      });
    }

    const score = possible === 0 ? 0 : Math.round((earned / possible) * 100);
    return {
      api,
      specFile,
      score,
      grade: gradeFor(score),
      findings,
      summary,
    };
  }

  private emptyAssessment(
    api: string,
    specFile: string,
    rules: { rule: RubricRule; category: string }[],
    error: string,
  ): SpecAssessment {
    return {
      api,
      specFile,
      score: 0,
      grade: "F",
      parseError: error,
      findings: [],
      summary: { high: { failed: 0, total: 0 }, medium: { failed: 0, total: 0 }, low: { failed: 0, total: 0 }, passedRules: 0, totalRules: rules.length },
    };
  }
}
