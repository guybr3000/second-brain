// Typed edges between memories — the "graph" layer. Symmetric relations (related,
// duplicate_of) are stored canonically (source_id < target_id) so an undirected pair has a
// single row; directed relations (supersedes, refines, derived_from) keep their direction.
import { query } from "./db.js";
import type { Memory } from "./memory.js";

export type Relation = "related" | "supersedes" | "refines" | "derived_from" | "duplicate_of";

const SYMMETRIC = new Set<Relation>(["related", "duplicate_of"]);

export interface Link {
  id: string;
  source_id: string;
  target_id: string;
  relation: string;
  weight: number;
  auto: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
}

// Order endpoints canonically for symmetric relations so (a,b) and (b,a) collapse to one row.
function canonical(source: string, target: string, relation: string): [string, string] {
  if (SYMMETRIC.has(relation as Relation) && source > target) return [target, source];
  return [source, target];
}

export interface LinkInput {
  source: string;
  target: string;
  relation?: Relation | string;
  weight?: number;
  auto?: boolean;
  metadata?: Record<string, unknown>;
}

export async function linkMemories(input: LinkInput): Promise<Link> {
  const relation = input.relation ?? "related";
  if (input.source === input.target) throw new Error("cannot link a memory to itself");
  const [src, tgt] = canonical(input.source, input.target, relation);
  const res = await query<Link>(
    `INSERT INTO memory_links (source_id, target_id, relation, weight, auto, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (source_id, target_id, relation)
     DO UPDATE SET weight = EXCLUDED.weight,
                   auto = memory_links.auto AND EXCLUDED.auto,
                   metadata = memory_links.metadata || EXCLUDED.metadata
     RETURNING *`,
    [src, tgt, relation, input.weight ?? 1.0, input.auto ?? false, input.metadata ?? {}],
  );
  return res.rows[0];
}

export async function deleteLink(source: string, target: string, relation = "related"): Promise<boolean> {
  const [src, tgt] = canonical(source, target, relation);
  // Match either stored direction defensively (in case an old row wasn't canonicalized).
  const res = await query(
    `DELETE FROM memory_links
     WHERE relation = $3 AND (
       (source_id = $1 AND target_id = $2) OR (source_id = $2 AND target_id = $1)
     )`,
    [src, tgt, relation],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface Neighbor {
  link: Link;
  direction: "out" | "in";
  memory: Memory;
}

// Link columns aliased (l.*) to avoid collisions with memory columns of the same name.
const LINK_COLS = `l.id AS link_id, l.source_id, l.target_id, l.relation, l.weight, l.auto,
  l.metadata AS link_metadata, l.created_at AS link_created_at`;
const NEIGHBOR_COLS = `m.id, m.content, m.type, m.tags, m.source, m.importance, m.metadata,
  m.created_at, m.updated_at, m.accessed_at, m.access_count`;

// All links touching `id`, paired with the memory on the other end (skips soft-deleted ones).
export async function getLinks(id: string): Promise<Neighbor[]> {
  const res = await query<any>(
    `SELECT ${LINK_COLS},
            CASE WHEN l.source_id = $1 THEN 'out' ELSE 'in' END AS direction,
            ${NEIGHBOR_COLS}
     FROM memory_links l
     JOIN memories m ON m.id = CASE WHEN l.source_id = $1 THEN l.target_id ELSE l.source_id END
     WHERE (l.source_id = $1 OR l.target_id = $1) AND m.deleted_at IS NULL
     ORDER BY l.weight DESC`,
    [id],
  );
  return res.rows.map((r) => ({
    direction: r.direction,
    link: {
      id: r.link_id, source_id: r.source_id, target_id: r.target_id, relation: r.relation,
      weight: r.weight, auto: r.auto, metadata: r.link_metadata, created_at: r.link_created_at,
    },
    memory: {
      id: r.id, content: r.content, type: r.type, tags: r.tags, source: r.source,
      importance: r.importance, metadata: r.metadata, created_at: r.created_at,
      updated_at: r.updated_at, accessed_at: r.accessed_at, access_count: r.access_count,
    } as Memory,
  }));
}

export interface Graph {
  nodes: (Memory & { degree: number })[];
  edges: Link[];
}

export interface GraphOptions {
  type?: string;
  tags?: string[];
  limit?: number;
}

// Nodes (filtered) + every edge whose BOTH endpoints are in the node set.
export async function getGraph(opts: GraphOptions = {}): Promise<Graph> {
  const clauses: string[] = ["deleted_at IS NULL"];
  const params: unknown[] = [];
  let i = 1;
  if (opts.type) { clauses.push(`type = $${i++}`); params.push(opts.type); }
  if (opts.tags && opts.tags.length) { clauses.push(`tags @> $${i++}`); params.push(opts.tags); }
  const limit = Math.min(opts.limit ?? 300, 1000);

  const nodesRes = await query<Memory>(
    `SELECT id, content, type, tags, source, importance, metadata,
            created_at, updated_at, accessed_at, access_count
     FROM memories WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${i}`,
    [...params, limit],
  );
  const ids = nodesRes.rows.map((n) => n.id);
  if (!ids.length) return { nodes: [], edges: [] };

  const edgesRes = await query<Link>(
    `SELECT * FROM memory_links WHERE source_id = ANY($1) AND target_id = ANY($1)`,
    [ids],
  );

  const degree = new Map<string, number>();
  for (const e of edgesRes.rows) {
    degree.set(e.source_id, (degree.get(e.source_id) ?? 0) + 1);
    degree.set(e.target_id, (degree.get(e.target_id) ?? 0) + 1);
  }
  return {
    nodes: nodesRes.rows.map((n) => ({ ...n, degree: degree.get(n.id) ?? 0 })),
    edges: edgesRes.rows,
  };
}

export interface AutoLinkOptions {
  k?: number;
  threshold?: number;
}

// Connect a memory to its top-k nearest neighbors (by stored embedding), creating `auto`
// `related` edges with weight = cosine similarity. Skips pairs already linked. Returns count.
export async function autoLinkMemory(id: string, opts: AutoLinkOptions = {}): Promise<number> {
  const k = opts.k ?? 5;
  const threshold = opts.threshold ?? 0.72;
  const res = await query<{ id: string; similarity: number }>(
    `WITH src AS (SELECT embedding FROM memories WHERE id = $1 AND deleted_at IS NULL)
     SELECT m.id, 1 - (m.embedding <=> src.embedding) AS similarity
     FROM memories m, src
     WHERE m.id <> $1 AND m.deleted_at IS NULL
       AND 1 - (m.embedding <=> src.embedding) >= $2
     ORDER BY m.embedding <=> src.embedding
     LIMIT $3`,
    [id, threshold, k],
  );
  let created = 0;
  for (const row of res.rows) {
    await linkMemories({
      source: id, target: row.id, relation: "related",
      weight: row.similarity, auto: true, metadata: { via: "auto-link" },
    });
    created++;
  }
  return created;
}
