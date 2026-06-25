// Memory CRUD + hybrid (semantic + keyword) search. This is the shared heart used by
// the MCP server, the REST API, and the recall/distill CLIs.
import { createHash } from "node:crypto";
import pgvector from "pgvector/pg";
import { query } from "./db.js";
import { embedDocument, embedQuery } from "./embeddings.js";
import { config } from "./config.js";
import { getRanking, type RankingSettings } from "./settings.js";

export type MemoryType = "user" | "feedback" | "project" | "reference" | "note";

export interface Memory {
  id: string;
  content: string;
  type: string;
  tags: string[];
  source: string | null;
  importance: number;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  accessed_at: string | null;
  access_count: number;
  archived_at?: string | null;
}

export interface SaveInput {
  content: string;
  type?: MemoryType | string;
  tags?: string[];
  source?: string | null;
  importance?: number;
  metadata?: Record<string, unknown>;
  createdAt?: string | Date | null; // backdate created_at/updated_at (e.g. imported history); default now()
}

export interface Filters {
  type?: string;
  tags?: string[]; // memory must contain ALL of these
  source?: string;
  minImportance?: number;
  createdAfter?: string;
  createdBefore?: string;
  includeArchived?: boolean; // include archived memories (default: exclude)
  archivedOnly?: boolean; // only archived memories (for the UI archived list)
}

export interface SearchOptions extends Filters {
  query: string;
  limit?: number;
  mode?: "hybrid" | "semantic" | "keyword";
  graph?: boolean; // 1-hop graph boost: lend score to linked neighbors (and pull strong ones in)
  excludeSuperseded?: boolean; // drop memories that a newer one `supersedes`
  weights?: Partial<RankingSettings>; // override ranking weights (else live settings/config defaults)
}

export interface SearchHit extends Memory {
  score: number; // fused ranking score
  similarity: number | null; // cosine similarity (0..1) when semantic arm matched
  keywordRank: number | null; // ts_rank when keyword arm matched
}

const SELECT_COLS = `id, content, type, tags, source, importance, metadata,
  created_at, updated_at, accessed_at, access_count, archived_at`;

function normalize(content: string): string {
  return content.trim().replace(/\s+/g, " ").toLowerCase();
}

function hashContent(content: string): string {
  return createHash("sha256").update(normalize(content)).digest("hex");
}

// Build a parameterized WHERE fragment for the optional filters, starting at $startIdx.
function buildFilters(f: Filters, startIdx: number): { sql: string; params: unknown[] } {
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: unknown[] = [];
  let i = startIdx;
  if (f.archivedOnly) clauses.push("archived_at IS NOT NULL");
  else if (!f.includeArchived) clauses.push("archived_at IS NULL");
  if (f.type) {
    clauses.push(`type = $${i++}`);
    params.push(f.type);
  }
  if (f.tags && f.tags.length) {
    clauses.push(`tags @> $${i++}`);
    params.push(f.tags);
  }
  if (f.source) {
    clauses.push(`source = $${i++}`);
    params.push(f.source);
  }
  if (f.minImportance != null) {
    clauses.push(`importance >= $${i++}`);
    params.push(f.minImportance);
  }
  if (f.createdAfter) {
    clauses.push(`created_at >= $${i++}`);
    params.push(f.createdAfter);
  }
  if (f.createdBefore) {
    clauses.push(`created_at <= $${i++}`);
    params.push(f.createdBefore);
  }
  return { sql: clauses.join(" AND "), params };
}

export async function saveMemory(input: SaveInput): Promise<{ memory: Memory; deduped: boolean }> {
  const content = input.content.trim();
  if (!content) throw new Error("content is required");

  const embedding = await embedDocument(content);
  const contentHash = hashContent(content);
  // Optional backdating: COALESCE($9, now()) lets imported history keep its original date
  // while new memories default to now(). On dedup we keep the existing created_at.
  const createdAt = input.createdAt ? new Date(input.createdAt) : null;

  // Upsert on content_hash: identical content refreshes metadata/tags instead of duplicating.
  const res = await query<Memory & { inserted: boolean }>(
    `INSERT INTO memories (content, embedding, type, tags, source, importance, metadata, content_hash, created_at, updated_at)
     VALUES ($1, $2::vector, $3, $4, $5, $6, $7, $8, COALESCE($9, now()), COALESCE($9, now()))
     ON CONFLICT (content_hash) WHERE deleted_at IS NULL
     DO UPDATE SET
       tags = EXCLUDED.tags,
       type = EXCLUDED.type,
       source = COALESCE(EXCLUDED.source, memories.source),
       importance = EXCLUDED.importance,
       metadata = memories.metadata || EXCLUDED.metadata,
       updated_at = now()
     RETURNING ${SELECT_COLS}, (xmax = 0) AS inserted`,
    [
      content,
      pgvector.toSql(embedding),
      input.type ?? "note",
      input.tags ?? [],
      input.source ?? null,
      input.importance ?? 3,
      input.metadata ?? {},
      contentHash,
      createdAt,
    ],
  );
  const row = res.rows[0];
  const deduped = !row.inserted;
  delete (row as { inserted?: boolean }).inserted;
  return { memory: row, deduped };
}

export async function getMemory(id: string): Promise<Memory | null> {
  const res = await query<Memory>(
    `SELECT ${SELECT_COLS} FROM memories WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  return res.rows[0] ?? null;
}

export async function listMemories(
  f: Filters & { limit?: number; offset?: number } = {},
): Promise<Memory[]> {
  const { sql, params } = buildFilters(f, 1);
  const limit = Math.min(f.limit ?? 50, 500);
  const offset = f.offset ?? 0;
  const res = await query<Memory>(
    `SELECT ${SELECT_COLS} FROM memories WHERE ${sql}
     ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return res.rows;
}

export async function updateMemory(
  id: string,
  patch: Partial<Pick<SaveInput, "content" | "type" | "tags" | "source" | "importance" | "metadata">>,
): Promise<Memory | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (patch.content != null) {
    const content = patch.content.trim();
    const embedding = await embedDocument(content);
    sets.push(`content = $${i++}`, `embedding = $${i++}::vector`, `content_hash = $${i++}`);
    params.push(content, pgvector.toSql(embedding), hashContent(content));
  }
  if (patch.type != null) { sets.push(`type = $${i++}`); params.push(patch.type); }
  if (patch.tags != null) { sets.push(`tags = $${i++}`); params.push(patch.tags); }
  if (patch.source !== undefined) { sets.push(`source = $${i++}`); params.push(patch.source); }
  if (patch.importance != null) { sets.push(`importance = $${i++}`); params.push(patch.importance); }
  if (patch.metadata != null) { sets.push(`metadata = $${i++}`); params.push(patch.metadata); }
  if (!sets.length) return getMemory(id);
  sets.push(`updated_at = now()`);
  const res = await query<Memory>(
    `UPDATE memories SET ${sets.join(", ")} WHERE id = $${i} AND deleted_at IS NULL
     RETURNING ${SELECT_COLS}`,
    [...params, id],
  );
  return res.rows[0] ?? null;
}

export async function deleteMemory(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE memories SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

async function touchAccessed(ids: string[]): Promise<void> {
  if (!ids.length) return;
  // Accessing a memory reinforces it: bump access stats and clear any archive flag.
  await query(
    `UPDATE memories SET accessed_at = now(), access_count = access_count + 1, archived_at = NULL
     WHERE id = ANY($1)`,
    [ids],
  );
}

// Archive (soft "forget") — excluded from recall, kept in the DB, reversible.
export async function archiveMemory(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE memories SET archived_at = now() WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NULL`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function unarchiveMemory(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE memories SET archived_at = NULL WHERE id = $1 AND deleted_at IS NULL AND archived_at IS NOT NULL`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

const RRF_K = 60;

export async function searchMemory(opts: SearchOptions): Promise<SearchHit[]> {
  const limit = Math.min(opts.limit ?? 8, 100);
  const mode = opts.mode ?? "hybrid";
  const pool = Math.max(limit * 4, 20); // over-fetch from each arm before fusing
  const byId = new Map<string, SearchHit>();

  if (mode === "hybrid" || mode === "semantic") {
    const vec = await embedQuery(opts.query);
    const { sql, params } = buildFilters(opts, 2);
    const res = await query<Memory & { similarity: number }>(
      `SELECT ${SELECT_COLS}, 1 - (embedding <=> $1::vector) AS similarity
       FROM memories WHERE ${sql}
       ORDER BY embedding <=> $1::vector LIMIT $${params.length + 2}`,
      [pgvector.toSql(vec), ...params, pool],
    );
    res.rows.forEach((row, idx) => {
      const hit = ensureHit(byId, row);
      hit.similarity = row.similarity;
      hit.score += 1 / (RRF_K + idx + 1);
    });
  }

  if (mode === "hybrid" || mode === "keyword") {
    const { sql, params } = buildFilters(opts, 2);
    const res = await query<Memory & { keyword_rank: number }>(
      `SELECT ${SELECT_COLS}, ts_rank(content_tsv, websearch_to_tsquery('english', $1)) AS keyword_rank
       FROM memories
       WHERE ${sql} AND content_tsv @@ websearch_to_tsquery('english', $1)
       ORDER BY keyword_rank DESC LIMIT $${params.length + 2}`,
      [opts.query, ...params, pool],
    );
    res.rows.forEach((row, idx) => {
      const hit = ensureHit(byId, row);
      hit.keywordRank = row.keyword_rank;
      hit.score += 1 / (RRF_K + idx + 1);
    });
  }

  // Resolve ranking weights (caller override → live UI settings → config defaults).
  const weights: RankingSettings = { ...config.ranking, ...(opts.weights ?? {}) };
  const fullWeights = opts.weights ? weights : await getRanking().catch(() => weights);

  // 1-hop graph boost (optional): lend relevance to linked neighbors before normalizing.
  if (opts.graph) await applyGraphBoost(byId, fullWeights.graphBoost);

  // Fold importance / recency / access into the (normalized) relevance score.
  applySignalBoost(byId, fullWeights);

  // Drop memories that a non-deleted newer memory `supersedes` (stale facts).
  if (opts.excludeSuperseded) await removeSuperseded(byId);

  const hits = [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  await touchAccessed(hits.map((h) => h.id));
  return hits;
}

const ACCESS_CAP = 30; // access_count value at which the access boost saturates

// Re-score every candidate: normalize RRF relevance to [0,1], then add weighted importance,
// recency (exponential half-life decay), and access-frequency terms. Pure JS over fetched rows.
function applySignalBoost(map: Map<string, SearchHit>, w: RankingSettings): void {
  const hits = [...map.values()];
  const maxRel = Math.max(...hits.map((h) => h.score), 1e-9);
  const now = Date.now();
  const accDenom = Math.log1p(ACCESS_CAP);
  for (const h of hits) {
    const rel = h.score / maxRel;
    const ageDays = Math.max(0, (now - new Date(h.created_at).getTime()) / 86_400_000);
    const recency = Math.exp(-ageDays / Math.max(1, w.halfLifeDays));
    const importance = (Math.min(5, Math.max(1, h.importance)) - 1) / 4;
    const access = Math.min(1, Math.log1p(h.access_count) / accDenom);
    h.score = rel + w.wImportance * importance + w.wRecency * recency + w.wAccess * access;
  }
}

// Add a fraction of each hit's relevance score to its linked neighbors (weighted by edge
// weight), pulling in strongly-connected neighbors the lexical/vector arms missed. 1 hop.
async function applyGraphBoost(map: Map<string, SearchHit>, graphBoost: number): Promise<void> {
  const ids = [...map.keys()];
  if (!ids.length || graphBoost <= 0) return;
  const edges = await query<{ source_id: string; target_id: string; weight: number }>(
    `SELECT source_id, target_id, weight FROM memory_links
     WHERE relation <> 'supersedes' AND (source_id = ANY($1) OR target_id = ANY($1))`,
    [ids],
  );
  const boosts = new Map<string, number>();
  const missing = new Set<string>();
  for (const e of edges.rows) {
    const a = map.get(e.source_id);
    const b = map.get(e.target_id);
    if (a) { boosts.set(e.target_id, (boosts.get(e.target_id) ?? 0) + a.score * graphBoost * (e.weight ?? 1)); if (!b) missing.add(e.target_id); }
    if (b) { boosts.set(e.source_id, (boosts.get(e.source_id) ?? 0) + b.score * graphBoost * (e.weight ?? 1)); if (!a) missing.add(e.source_id); }
  }
  if (missing.size) {
    const rows = await query<Memory>(
      `SELECT ${SELECT_COLS} FROM memories WHERE id = ANY($1) AND deleted_at IS NULL`,
      [[...missing]],
    );
    for (const row of rows.rows) ensureHit(map, row);
  }
  for (const [id, add] of boosts) { const h = map.get(id); if (h) h.score += add; }
}

// Remove candidates that are the older side of a `supersedes` link whose newer side is alive.
async function removeSuperseded(map: Map<string, SearchHit>): Promise<void> {
  const ids = [...map.keys()];
  if (!ids.length) return;
  const res = await query<{ target_id: string }>(
    `SELECT DISTINCT l.target_id FROM memory_links l
     JOIN memories s ON s.id = l.source_id AND s.deleted_at IS NULL
     WHERE l.relation = 'supersedes' AND l.target_id = ANY($1)`,
    [ids],
  );
  for (const r of res.rows) map.delete(r.target_id);
}

function ensureHit(map: Map<string, SearchHit>, row: Memory): SearchHit {
  let hit = map.get(row.id);
  if (!hit) {
    hit = { ...row, score: 0, similarity: null, keywordRank: null };
    map.set(row.id, hit);
  }
  return hit;
}

export interface MemoryHealth {
  active: number; // non-deleted, non-archived
  archived: number;
  neverRecalled: number; // active with access_count = 0
  orphans: number; // active with no links
  stale: number; // active, > 90d old, access_count <= 1
  superseded: number; // active memories a newer one supersedes
  pendingCandidates: number;
}

export interface Stats {
  total: number;
  byType: Record<string, number>;
  totalTags: number;
  lastCreated: string | null;
  health: MemoryHealth;
}

export async function stats(): Promise<Stats> {
  const total = await query<{ count: string }>(
    `SELECT count(*)::int AS count FROM memories WHERE deleted_at IS NULL`,
  );
  const byType = await query<{ type: string; count: number }>(
    `SELECT type, count(*)::int AS count FROM memories WHERE deleted_at IS NULL AND archived_at IS NULL GROUP BY type ORDER BY count DESC`,
  );
  const tags = await query<{ count: number }>(
    `SELECT count(DISTINCT t)::int AS count FROM memories, unnest(tags) t WHERE deleted_at IS NULL`,
  );
  const last = await query<{ created_at: string }>(
    `SELECT created_at FROM memories WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
  );
  const health = await query<{ [k: string]: number }>(
    `SELECT
       count(*) FILTER (WHERE archived_at IS NULL)::int AS active,
       count(*) FILTER (WHERE archived_at IS NOT NULL)::int AS archived,
       count(*) FILTER (WHERE archived_at IS NULL AND access_count = 0)::int AS never_recalled,
       count(*) FILTER (WHERE archived_at IS NULL AND created_at < now() - interval '90 days' AND access_count <= 1)::int AS stale
     FROM memories WHERE deleted_at IS NULL`,
  );
  const orphans = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM memories m
     WHERE m.deleted_at IS NULL AND m.archived_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM memory_links l WHERE l.source_id = m.id OR l.target_id = m.id)`,
  );
  const superseded = await query<{ count: number }>(
    `SELECT count(DISTINCT l.target_id)::int AS count FROM memory_links l
     JOIN memories s ON s.id = l.source_id AND s.deleted_at IS NULL
     JOIN memories t ON t.id = l.target_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
     WHERE l.relation = 'supersedes'`,
  );
  const pending = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM candidate_memories WHERE status = 'pending'`,
  );
  const h = health.rows[0] ?? {};
  return {
    total: Number(total.rows[0]?.count ?? 0),
    byType: Object.fromEntries(byType.rows.map((r) => [r.type, r.count])),
    totalTags: Number(tags.rows[0]?.count ?? 0),
    lastCreated: last.rows[0]?.created_at ?? null,
    health: {
      active: Number(h.active ?? 0),
      archived: Number(h.archived ?? 0),
      neverRecalled: Number(h.never_recalled ?? 0),
      orphans: Number(orphans.rows[0]?.count ?? 0),
      stale: Number(h.stale ?? 0),
      superseded: Number(superseded.rows[0]?.count ?? 0),
      pendingCandidates: Number(pending.rows[0]?.count ?? 0),
    },
  };
}

export interface DuplicatePair {
  a: Memory;
  b: Memory;
  similarity: number;
}

// Find pairs of distinct memories whose embeddings are within `threshold` cosine similarity.
export async function findDuplicates(threshold = 0.95, limit = 50): Promise<DuplicatePair[]> {
  const res = await query<any>(
    `SELECT a.id AS a_id, b.id AS b_id, 1 - (a.embedding <=> b.embedding) AS similarity,
            a.content AS a_content, b.content AS b_content,
            a.type AS a_type, b.type AS b_type
     FROM memories a
     JOIN memories b ON a.id < b.id
     WHERE a.deleted_at IS NULL AND b.deleted_at IS NULL
       AND 1 - (a.embedding <=> b.embedding) >= $1
     ORDER BY similarity DESC
     LIMIT $2`,
    [threshold, limit],
  );
  return res.rows.map((r) => ({
    similarity: r.similarity,
    a: { id: r.a_id, content: r.a_content, type: r.a_type } as Memory,
    b: { id: r.b_id, content: r.b_content, type: r.b_type } as Memory,
  }));
}
