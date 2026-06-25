// REST API for the Second Brain + serves the web UI. Run with `npm run api`.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { config } from "../core/config.js";
import {
  saveMemory,
  searchMemory,
  listMemories,
  getMemory,
  updateMemory,
  deleteMemory,
  unarchiveMemory,
  findDuplicates,
  stats,
} from "../core/memory.js";
import { distillAndSave } from "../core/distill.js";
import { rerankMemories } from "../core/rerank.js";
import { embedQuery } from "../core/embeddings.js";
import {
  linkMemories,
  deleteLink,
  getLinks,
  getGraph,
  autoLinkMemory,
} from "../core/links.js";
import { dream, listDreamRuns } from "../core/dream.js";
import { reflect } from "../core/reflect.js";
import { forget } from "../core/forget.js";
import { listCandidates, approveCandidate, rejectCandidate } from "../core/candidates.js";
import { freeze, listSnapshots, pruneSnapshots, deleteSnapshot, restoreSnapshot } from "../core/freeze.js";
import { getSettings, updateSettings, getRanking, updateRanking } from "../core/settings.js";
import { startScheduler } from "../core/scheduler.js";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, "..", "..", "web");

const app = Fastify({ logger: { level: "warn" } });

await app.register(fastifyStatic, { root: webRoot, prefix: "/" });

// --- Search ---
// Body may include: query, limit, mode, filters, graph, excludeSuperseded, weights, rerank.
app.post("/api/search", async (req) => {
  const b = (req.body ?? {}) as any;
  if (!b.query) return { count: 0, hits: [] };
  const opts = { ...b, excludeSuperseded: b.excludeSuperseded ?? true };
  let hits = await searchMemory(opts);
  if (b.rerank) hits = await rerankMemories(b.query, hits, b.limit ?? hits.length);
  return { count: hits.length, hits, reranked: !!b.rerank };
});

// --- CRUD ---
app.get("/api/memories", async (req) => {
  const q = (req.query ?? {}) as any;
  return listMemories({
    type: q.type,
    source: q.source,
    tags: q.tags ? String(q.tags).split(",").filter(Boolean) : undefined,
    limit: q.limit ? Number(q.limit) : undefined,
    offset: q.offset ? Number(q.offset) : undefined,
    includeArchived: q.includeArchived === "1" || q.includeArchived === "true",
    archivedOnly: q.archivedOnly === "1" || q.archivedOnly === "true",
  });
});

app.post("/api/memories/:id/unarchive", async (req, reply) => {
  const { id } = req.params as { id: string };
  const ok = await unarchiveMemory(id);
  if (!ok) reply.code(404);
  return { ok };
});

app.post("/api/memories", async (req, reply) => {
  try {
    const { memory, deduped } = await saveMemory((req.body ?? {}) as any);
    return { memory, deduped };
  } catch (e) {
    reply.code(400);
    return { error: (e as Error).message };
  }
});

app.get("/api/memories/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  const m = await getMemory(id);
  if (!m) reply.code(404);
  return m ?? { error: "not found" };
});

app.patch("/api/memories/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  const m = await updateMemory(id, (req.body ?? {}) as any);
  if (!m) reply.code(404);
  return m ?? { error: "not found" };
});

app.delete("/api/memories/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  const ok = await deleteMemory(id);
  if (!ok) reply.code(404);
  return { ok };
});

// --- Extras ---
app.get("/api/stats", async () => stats());

app.get("/api/duplicates", async (req) => {
  const q = (req.query ?? {}) as any;
  return findDuplicates(q.threshold ? Number(q.threshold) : 0.95);
});

app.post("/api/distill", async (req, reply) => {
  const b = (req.body ?? {}) as any;
  if (!b.text) {
    reply.code(400);
    return { error: "text is required" };
  }
  return distillAndSave(b.text, b.source);
});

// --- Graph / links ---
app.get("/api/graph", async (req) => {
  const q = (req.query ?? {}) as any;
  return getGraph({
    type: q.type || undefined,
    tags: q.tags ? String(q.tags).split(",").filter(Boolean) : undefined,
    limit: q.limit ? Number(q.limit) : undefined,
  });
});

app.get("/api/memories/:id/links", async (req) => {
  const { id } = req.params as { id: string };
  return getLinks(id);
});

app.post("/api/links", async (req, reply) => {
  const b = (req.body ?? {}) as any;
  if (!b.source || !b.target) {
    reply.code(400);
    return { error: "source and target are required" };
  }
  try {
    return await linkMemories(b);
  } catch (e) {
    reply.code(400);
    return { error: (e as Error).message };
  }
});

app.delete("/api/links", async (req, reply) => {
  const b = (req.body ?? {}) as any;
  if (!b.source || !b.target) {
    reply.code(400);
    return { error: "source and target are required" };
  }
  return { ok: await deleteLink(b.source, b.target, b.relation ?? "related") };
});

app.post("/api/memories/:id/autolink", async (req) => {
  const { id } = req.params as { id: string };
  const b = (req.body ?? {}) as any;
  const created = await autoLinkMemory(id, { k: b.k, threshold: b.threshold });
  return { created };
});

// --- Dreaming ---
app.post("/api/dream", async (_req, reply) => {
  try {
    return await dream();
  } catch (e) {
    reply.code(409);
    return { error: (e as Error).message };
  }
});

app.get("/api/dream/runs", async (req) => {
  const q = (req.query ?? {}) as any;
  return listDreamRuns(q.limit ? Number(q.limit) : undefined);
});

// --- Capture → promote (reflect job + review queue) ---
app.post("/api/reflect", async (_req, reply) => {
  try {
    return await reflect();
  } catch (e) {
    reply.code(409);
    return { error: (e as Error).message };
  }
});

// --- Forget (decay/archival + contradiction supersede) ---
app.post("/api/forget", async (_req, reply) => {
  try {
    return await forget();
  } catch (e) {
    reply.code(409);
    return { error: (e as Error).message };
  }
});

app.get("/api/candidates", async (req) => {
  const q = (req.query ?? {}) as any;
  return listCandidates(q.status ?? "pending", q.limit ? Number(q.limit) : undefined);
});

app.post("/api/candidates/:id/approve", async (req, reply) => {
  const { id } = req.params as { id: string };
  const res = await approveCandidate(id, (req.body ?? {}) as any);
  if (!res) { reply.code(404); return { error: "no pending candidate with that id" }; }
  return res;
});

app.post("/api/candidates/:id/reject", async (req, reply) => {
  const { id } = req.params as { id: string };
  const ok = await rejectCandidate(id);
  if (!ok) reply.code(404);
  return { ok };
});

// --- Brain-Freeze (snapshots) ---
app.get("/api/snapshots", async () => listSnapshots());

app.post("/api/freeze", async (_req, reply) => {
  try {
    return await freeze("manual");
  } catch (e) {
    reply.code(500);
    return { error: (e as Error).message };
  }
});

app.post("/api/snapshots/prune", async (req) => {
  const b = (req.body ?? {}) as any;
  const removed = await pruneSnapshots(b.retentionDays ?? 7);
  return { removed };
});

app.delete("/api/snapshots/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  const ok = await deleteSnapshot(id);
  if (!ok) reply.code(404);
  return { ok };
});

app.post("/api/snapshots/:id/restore", async (req, reply) => {
  const { id } = req.params as { id: string };
  const b = (req.body ?? {}) as any;
  if (b.confirm !== true) {
    reply.code(400);
    return { error: "restore requires { confirm: true }" };
  }
  try {
    await restoreSnapshot(id);
    return { ok: true, note: "Restart the API after a restore to refresh cached pgvector types." };
  } catch (e) {
    reply.code(500);
    return { error: (e as Error).message };
  }
});

// --- Settings ---
app.get("/api/settings", async () => getSettings());

app.put("/api/settings", async (req) => updateSettings((req.body ?? {}) as any));

// --- Ranking weights (live-tunable) ---
app.get("/api/ranking", async () => getRanking());

app.put("/api/ranking", async (req) => updateRanking((req.body ?? {}) as any));

app
  .listen({ port: config.apiPort, host: "127.0.0.1" })
  .then(async () => {
    console.log(`Second Brain UI + API on http://localhost:${config.apiPort}`);
    // Warm up the embedding model so the first search is fast.
    embedQuery("warmup").catch(() => {});
    // Start the in-app scheduler for Dreaming + Brain-Freeze (reads schedules from the DB).
    startScheduler();
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
