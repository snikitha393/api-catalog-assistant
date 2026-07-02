/**
 * Shared domain types for the API Catalog Assistant.
 */

// ---- Catalog ----
export interface CatalogApi {
  name: string;
  domain: string;
  status: string; // raw value from catalog (may be inconsistently cased, e.g. "Production")
  tags: string[];
  endpoints: number;
  onboardedDate: string;
  owner: string;
  dependencies: string[];
  protocol: string;
  gateway: string | null;
}

export interface Catalog {
  apis: CatalogApi[];
}

// A normalized view we compute once and reuse everywhere.
export type NormalizedStatus =
  | "production"
  | "beta"
  | "deprecated"
  | "development"
  | "unknown";

export interface NormalizedApi extends CatalogApi {
  /** lowercased, trimmed status */
  normStatus: NormalizedStatus;
  /** apis that this api depends on (raw names) */
  dependsOn: string[];
  /** apis that depend on this api (reverse edges) */
  dependents: string[];
  /** true if the api is reachable from the public internet (heuristic) */
  isExternal: boolean;
  /** true if a real edge gateway fronts it (not internal-mesh / null) */
  behindEdgeGateway: boolean;
  /** whether a spec file exists for this api */
  hasSpec: boolean;
}

// ---- Rubric ----
export type Severity = "low" | "medium" | "high";

export interface RubricRule {
  id: string;
  title: string;
  severity: Severity;
  description: string;
  example?: string;
}

export interface RubricCategory {
  id: string;
  name: string;
  rules: RubricRule[];
}

export interface Rubric {
  version: string;
  description: string;
  categories: RubricCategory[];
}

// ---- Assessment ----
export interface Finding {
  ruleId: string;
  ruleTitle: string;
  category: string;
  severity: Severity;
  passed: boolean;
  /** human-readable explanation of what failed (or that it passed) */
  detail: string;
  /** concrete, copy-pasteable fixes */
  fixes: string[];
  /** specific locations in the spec, e.g. "POST /payments" */
  locations: string[];
}

export interface SpecAssessment {
  api: string;
  specFile: string;
  /** 0-100 weighted quality score */
  score: number;
  /** letter grade derived from score */
  grade: string;
  parseError?: string;
  findings: Finding[];
  summary: {
    high: { failed: number; total: number };
    medium: { failed: number; total: number };
    low: { failed: number; total: number };
    passedRules: number;
    totalRules: number;
  };
}

// ---- Scenarios ----
export interface Scenario {
  id: string;
  type: "qa" | "assess" | "ambiguous";
  prompt: string;
}

export interface ScenariosFile {
  version: string;
  description: string;
  types: Record<string, string>;
  scenarios: Scenario[];
}
