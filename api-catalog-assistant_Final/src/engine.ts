import { LoadedData } from "./data.js";
import { NormalizedApi } from "./types.js";

/**
 * The query engine exposes deterministic, testable operations over the catalog.
 * The LLM router calls these as tools; it never has to compute graph traversals
 * or filtering itself, which keeps answers accurate and auditable.
 */
export class CatalogEngine {
  constructor(private data: LoadedData) {}

  private slim(a: NormalizedApi) {
    return {
      name: a.name,
      domain: a.domain,
      status: a.status,
      normStatus: a.normStatus,
      tags: a.tags,
      endpoints: a.endpoints,
      owner: a.owner,
      protocol: a.protocol,
      gateway: a.gateway,
      dependencies: a.dependsOn,
      dependents: a.dependents,
      hasSpec: a.hasSpec,
    };
  }

  /** All APIs (slim view). */
  listAll() {
    return this.data.apis.map((a) => this.slim(a));
  }

  /** Distinct facet values to help callers build precise filters. */
  facets() {
    const domains = new Set<string>();
    const statuses = new Set<string>();
    const tags = new Set<string>();
    const gateways = new Set<string>();
    const protocols = new Set<string>();
    for (const a of this.data.apis) {
      domains.add(a.domain);
      statuses.add(a.status);
      gateways.add(a.gateway ?? "(none)");
      protocols.add(a.protocol);
      a.tags.forEach((t) => tags.add(t));
    }
    return {
      domains: [...domains].sort(),
      statuses: [...statuses].sort(),
      tags: [...tags].sort(),
      gateways: [...gateways].sort(),
      protocols: [...protocols].sort(),
    };
  }

  /**
   * Filter APIs by multiple optional criteria. Matching is case-insensitive and
   * tolerant of the catalog's status-casing inconsistencies.
   */
  search(opts: {
    domain?: string;
    status?: string; // normalized: production|beta|deprecated|development
    tagsAny?: string[];
    tagsAll?: string[];
    protocol?: string;
    gateway?: string;
    text?: string; // free-text match over name/domain/tags
  }) {
    let res = this.data.apis;
    if (opts.domain) {
      const d = opts.domain.toLowerCase();
      res = res.filter((a) => a.domain.toLowerCase() === d);
    }
    if (opts.status) {
      const s = opts.status.toLowerCase();
      res = res.filter((a) => a.normStatus === s);
    }
    if (opts.protocol) {
      const p = opts.protocol.toLowerCase();
      res = res.filter((a) => a.protocol.toLowerCase() === p);
    }
    if (opts.gateway) {
      const g = opts.gateway.toLowerCase();
      res = res.filter((a) => (a.gateway ?? "(none)").toLowerCase() === g);
    }
    if (opts.tagsAny?.length) {
      const want = opts.tagsAny.map((t) => t.toLowerCase());
      res = res.filter((a) =>
        a.tags.some((t) => want.includes(t.toLowerCase())),
      );
    }
    if (opts.tagsAll?.length) {
      const want = opts.tagsAll.map((t) => t.toLowerCase());
      res = res.filter((a) =>
        want.every((w) => a.tags.map((t) => t.toLowerCase()).includes(w)),
      );
    }
    if (opts.text) {
      const q = opts.text.toLowerCase();
      res = res.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.domain.toLowerCase().includes(q) ||
          a.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }
    return res.map((a) => this.slim(a));
  }

  /** Get one API by exact name. */
  get(name: string) {
    const a = this.data.byName.get(name);
    return a ? this.slim(a) : null;
  }

  /**
   * Direct dependents: which APIs would be affected if `name` goes down.
   * Optionally include the full transitive blast radius.
   */
  dependentsOf(name: string, transitive = false) {
    const target = this.data.byName.get(name);
    if (!target) return { exists: false, direct: [], transitive: [] as string[] };
    const direct = target.dependents.slice();
    if (!transitive) return { exists: true, direct, transitive: [] as string[] };

    const seen = new Set<string>();
    const stack = [...direct];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const node = this.data.byName.get(cur);
      if (node) stack.push(...node.dependents);
    }
    return { exists: true, direct, transitive: [...seen] };
  }

  /** Dependencies of an API (what it needs to function). */
  dependenciesOf(name: string, transitive = false) {
    const target = this.data.byName.get(name);
    if (!target) return { exists: false, direct: [], transitive: [] as string[] };
    const direct = target.dependsOn.slice();
    if (!transitive) return { exists: true, direct, transitive: [] as string[] };
    const seen = new Set<string>();
    const stack = [...direct];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const node = this.data.byName.get(cur);
      if (node) stack.push(...node.dependsOn);
    }
    return { exists: true, direct, transitive: [...seen] };
  }

  /**
   * APIs that are exposed externally but not fronted by an edge gateway.
   * "External" = tagged `external`. "Behind a gateway" = a real edge gateway
   * (kong/apigee/legacy-esb), NOT the internal service mesh and NOT null.
   */
  externalWithoutGateway() {
    return this.data.apis
      .filter((a) => a.isExternal && !a.behindEdgeGateway)
      .map((a) => ({ ...this.slim(a), reason: a.gateway === null ? "no gateway set" : `behind ${a.gateway} (not an edge gateway)` }));
  }

  /**
   * Deprecated APIs that still have active (non-deprecated) dependents.
   * Returns each deprecated API with the list of active dependents.
   */
  deprecatedStillDependedOn() {
    const out: { api: string; activeDependents: string[]; allDependents: string[] }[] = [];
    for (const a of this.data.apis) {
      if (a.normStatus !== "deprecated") continue;
      const active = a.dependents.filter((d) => {
        const node = this.data.byName.get(d);
        return node && node.normStatus !== "deprecated";
      });
      out.push({ api: a.name, activeDependents: active, allDependents: a.dependents.slice() });
    }
    return out;
  }

  /** Resolve a fuzzy human term (e.g. "billing", "search service") to candidate APIs. */
  resolveTerm(term: string) {
    const raw = term.toLowerCase();
    // Try the whole phrase first (handles "billing", "search service").
    const whole = raw.replace(/[-_\s]?api$/i, "").trim();

    // Also tokenize: strip filler words and match each meaningful token against
    // api name / domain / tags. This lets a full sentence ("...the search
    // service...") still surface search-api.
    const STOP = new Set([
      "the", "a", "an", "for", "to", "so", "i", "can", "call", "its", "it", "me",
      "give", "get", "show", "spec", "specs", "service", "services", "api", "apis",
      "of", "is", "any", "good", "endpoint", "endpoints", "and", "or", "with",
      "want", "need", "build", "building", "feature", "that", "sends", "which",
      "do", "does", "have", "are", "this", "please", "from", "on", "in", "my",
    ]);
    const tokens = raw
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .map((t) => t.replace(/[-_]?api$/i, "").trim())
      .filter((t) => t.length > 2 && !STOP.has(t));

    const matches = (a: NormalizedApi, q: string) =>
      a.name.toLowerCase().includes(q) ||
      a.domain.toLowerCase().includes(q) ||
      a.tags.some((t) => t.toLowerCase().includes(q));

    const exact = this.data.apis.filter(
      (a) => a.name.toLowerCase() === `${whole}-api` || a.name.toLowerCase() === whole,
    );

    // Score candidates by how many distinct query terms they hit.
    const queries = [whole, ...tokens].filter((q, i, arr) => q && arr.indexOf(q) === i);
    const scored = new Map<string, { api: NormalizedApi; hits: number }>();
    for (const a of this.data.apis) {
      let hits = 0;
      for (const q of queries) if (matches(a, q)) hits++;
      if (hits > 0) scored.set(a.name, { api: a, hits });
    }
    const candidates = [...scored.values()]
      .sort((x, y) => y.hits - x.hits)
      .map((s) => this.slim(s.api));

    return {
      term,
      tokens,
      exactMatch: exact.length === 1 ? this.slim(exact[0]) : null,
      candidates,
    };
  }
}
