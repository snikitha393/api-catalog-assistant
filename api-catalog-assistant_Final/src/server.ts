import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadData } from "./data.js";
import { Router } from "./router.js";
import { CatalogEngine } from "./engine.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });

const data = loadData();
const router = new Router(data);
const engine = new CatalogEngine(data);

app.get("/health", async () => ({
  status: "ok",
  apis: data.apis.length,
  specs: data.specFiles.size,
  llm: router.hasLLM() ? "enabled" : "fallback (no ANTHROPIC_API_KEY)",
}));

// Natural-language Q&A + ambiguous handling.
app.post("/api/chat", async (req, reply) => {
  const body = req.body as { message?: string; history?: { role: "user" | "assistant"; content: string }[] };
  const message = (body?.message ?? "").trim();
  if (!message) return reply.code(400).send({ error: "message is required" });
  const history = Array.isArray(body?.history) ? body.history.slice(-8) : [];
  const result = await router.ask(message, history);
  return result;
});

// Assess one spec against the rubric (full detail).
app.get("/api/assess/:api", async (req, reply) => {
  const { api } = req.params as { api: string };
  const assessment = router.assess(api);
  if (assessment.parseError && assessment.findings.length === 0) {
    return reply.code(404).send(assessment);
  }
  return assessment;
});

// Rank all specs.
app.get("/api/rank", async () => {
  return router.rankSpecs().map((a) => ({
    api: a.api,
    score: a.score,
    grade: a.grade,
    high: a.summary.high,
    medium: a.summary.medium,
    low: a.summary.low,
  }));
});

// Raw catalog + facets for the UI.
app.get("/api/catalog", async () => engine.listAll());
app.get("/api/facets", async () => engine.facets());
app.get("/api/specs", async () => [...data.specFiles].map((f) => f.replace(/\.(yaml|yml)$/, "")));

// Serve the single-page UI.
app.get("/", async (_req, reply) => {
  const html = readFileSync(join(__dirname, "..", "public", "index.html"), "utf-8");
  reply.type("text/html").send(html);
});

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

app
  .listen({ port, host })
  .then((addr) => {
    app.log.info(`API Catalog Assistant listening on ${addr}`);
    app.log.info(`LLM mode: ${router.hasLLM() ? "enabled" : "fallback"}`);
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
