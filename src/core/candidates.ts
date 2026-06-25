// Review queue for candidate memories proposed by the reflect job. Candidates wait as `pending`
// until a human (UI/MCP) approves (→ promoted into `memories` via saveMemory) or rejects them.
import { query } from "./db.js";
import { saveMemory, type Memory, type MemoryType } from "./memory.js";

const VALID_TYPES: MemoryType[] = ["user", "feedback", "project", "reference", "note"];

export interface Candidate {
  id: string;
  content: string;
  suggested_type: string;
  suggested_tags: string[];
  suggested_importance: number;
  provenance: Record<string, unknown>;
  novelty: number | null;
  status: string;
  memory_id: string | null;
  created_at: string;
  decided_at: string | null;
}

const COLS = `id, content, suggested_type, suggested_tags, suggested_importance,
  provenance, novelty, status, memory_id, created_at, decided_at`;

export interface CandidateInput {
  content: string;
  type?: string;
  tags?: string[];
  importance?: number;
  provenance?: Record<string, unknown>;
  novelty?: number | null;
}

export async function insertCandidate(c: CandidateInput): Promise<Candidate> {
  const type = VALID_TYPES.includes(c.type as MemoryType) ? c.type : "note";
  const res = await query<Candidate>(
    `INSERT INTO candidate_memories
       (content, suggested_type, suggested_tags, suggested_importance, provenance, novelty)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLS}`,
    [c.content.trim(), type, c.tags ?? [], c.importance ?? 3, c.provenance ?? {}, c.novelty ?? null],
  );
  return res.rows[0];
}

export async function listCandidates(status = "pending", limit = 100): Promise<Candidate[]> {
  const res = await query<Candidate>(
    `SELECT ${COLS} FROM candidate_memories WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
    [status, Math.min(limit, 500)],
  );
  return res.rows;
}

export async function countPending(): Promise<number> {
  const res = await query<{ count: string }>(
    `SELECT count(*)::int AS count FROM candidate_memories WHERE status = 'pending'`,
  );
  return Number(res.rows[0]?.count ?? 0);
}

export async function rejectCandidate(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE candidate_memories SET status = 'rejected', decided_at = now()
     WHERE id = $1 AND status = 'pending'`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

// Promote a pending candidate into a real memory. `overrides` lets the reviewer edit before saving.
export async function approveCandidate(
  id: string,
  overrides: Partial<Pick<CandidateInput, "content" | "type" | "tags" | "importance">> = {},
): Promise<{ memory: Memory; deduped: boolean } | null> {
  const found = await query<Candidate>(
    `SELECT ${COLS} FROM candidate_memories WHERE id = $1 AND status = 'pending'`,
    [id],
  );
  const c = found.rows[0];
  if (!c) return null;

  const type = overrides.type ?? c.suggested_type;
  // Preserve the original date for promoted history (e.g. an imported ChatGPT conversation),
  // so recency ranking and decay treat it by when it actually happened — not when approved.
  const originalTime = (c.provenance as { originalTime?: unknown } | null)?.originalTime;
  const { memory, deduped } = await saveMemory({
    content: overrides.content ?? c.content,
    type: VALID_TYPES.includes(type as MemoryType) ? type : "note",
    tags: overrides.tags ?? c.suggested_tags,
    importance: overrides.importance ?? c.suggested_importance,
    source: "promoted",
    createdAt: typeof originalTime === "string" ? originalTime : undefined,
    metadata: { promotedFrom: c.id, provenance: c.provenance },
  });
  await query(
    `UPDATE candidate_memories SET status = 'approved', memory_id = $2, decided_at = now() WHERE id = $1`,
    [id, memory.id],
  );
  return { memory, deduped };
}
