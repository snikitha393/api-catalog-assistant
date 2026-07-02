import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Catalog,
  CatalogApi,
  NormalizedApi,
  NormalizedStatus,
  Rubric,
  ScenariosFile,
} from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(__dirname, "..", "data");
export const SPECS_DIR = join(DATA_DIR, "specs");

function normStatus(raw: string): NormalizedStatus {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "production" || s === "prod") return "production";
  if (s === "beta") return "beta";
  if (s === "deprecated") return "deprecated";
  if (s === "development" || s === "dev") return "development";
  return "unknown";
}

/**
 * A gateway counts as an "edge" gateway (internet-facing reverse proxy) when it
 * is a real API gateway product, not the internal service mesh and not absent.
 * This is a heuristic and is surfaced to the user as such.
 */
function isEdgeGateway(gateway: string | null): boolean {
  if (!gateway) return false;
  const g = gateway.toLowerCase();
  if (g === "internal-mesh") return false; // east-west service mesh, not an edge gateway
  return true; // kong-prod, apigee-edge, legacy-esb all front external traffic
}

export interface LoadedData {
  catalog: Catalog;
  apis: NormalizedApi[];
  byName: Map<string, NormalizedApi>;
  rubric: Rubric;
  scenarios: ScenariosFile;
  specFiles: Set<string>;
}

export function loadData(): LoadedData {
  const catalog: Catalog = JSON.parse(
    readFileSync(join(DATA_DIR, "catalog.json"), "utf-8"),
  );
  const rubric: Rubric = JSON.parse(
    readFileSync(join(DATA_DIR, "rubric.json"), "utf-8"),
  );
  const scenarios: ScenariosFile = JSON.parse(
    readFileSync(join(DATA_DIR, "scenarios.json"), "utf-8"),
  );

  const specFiles = new Set(
    existsSync(SPECS_DIR)
      ? readdirSync(SPECS_DIR).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
      : [],
  );

  // First pass: build normalized records.
  const apis: NormalizedApi[] = catalog.apis.map((a: CatalogApi) => ({
    ...a,
    normStatus: normStatus(a.status),
    dependsOn: Array.isArray(a.dependencies) ? [...a.dependencies] : [],
    dependents: [],
    isExternal: Array.isArray(a.tags) && a.tags.includes("external"),
    behindEdgeGateway: isEdgeGateway(a.gateway),
    hasSpec: specFiles.has(`${a.name}.yaml`) || specFiles.has(`${a.name}.yml`),
  }));

  const byName = new Map(apis.map((a) => [a.name, a]));

  // Second pass: compute reverse dependency edges.
  for (const a of apis) {
    for (const dep of a.dependsOn) {
      const target = byName.get(dep);
      if (target) target.dependents.push(a.name);
    }
  }

  return { catalog, apis, byName, rubric, scenarios, specFiles };
}

export function specPathForApi(api: string): string | null {
  for (const ext of ["yaml", "yml"]) {
    const p = join(SPECS_DIR, `${api}.${ext}`);
    if (existsSync(p)) return p;
  }
  return null;
}

export function readSpecRaw(api: string): string | null {
  const p = specPathForApi(api);
  return p ? readFileSync(p, "utf-8") : null;
}
