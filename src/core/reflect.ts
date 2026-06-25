// "Reflect" — mine unprocessed session_log rows into candidate memories for review. Reuses the
// distill extractor, scrubs secrets, and drops candidates that already exist (high similarity to a
// stored memory). Candidates land in the review queue (candidate_memories) as `pending`; nothing is
// promoted automatically. A module-level guard prevents overlapping runs.
import pgvector from "pgvector/pg";
import { query } from "./db.js";
import { embedDocument } from "./embeddings.js";
import { extractDurableFacts } from "./distill.js";
import { insertCandidate } from "./candidates.js";
import { redactSecrets, looksSecret } from "./secrets.js";
import { getSettings, markLastRun } from "./settings.js";

let running = false;
const NOVELTY_SKIP = 0.92; // candidate >= this similar to an existing memory ⇒ already known, skip

export interface ReflectReport {
  sessions: number;
  extracted: number;
  candidates: number;
  skippedKnown: number;
  skippedSecret: number;
}

// Options let callers mine a targeted slice (e.g. only substantial conversations, unbounded)
// while the scheduler keeps its default small batch over everything unprocessed.
export interface ReflectOptions {
  minLength?: number; // only mine session_log rows whose content is at least this long
  limit?: number; // max rows this run (default: reflect.batch from settings)
}

const clampImportance = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(5, Math.round(n))) : 3;
};

export async function reflect(opts: ReflectOptions = {}): Promise<ReflectReport> {
  if (running) throw new Error("a reflect pass is already in progress");
  running = true;
  const report: ReflectReport = { sessions: 0, extracted: 0, candidates: 0, skippedKnown: 0, skippedSecret: 0 };
  try {
    const batch = opts.limit ?? (await getSettings()).reflect.batch ?? 20;
    const minLength = opts.minLength ?? 0;
    const rows = await query<{ id: string; content: string; project: string | null; created_at: string }>(
      `SELECT id, content, project, created_at FROM session_log
       WHERE processed_at IS NULL AND length(content) >= $2 ORDER BY created_at LIMIT $1`,
      [batch, minLength],
    );

    for (const row of rows.rows) {
      report.sessions++;
      let extracted: { content: string; type?: string; tags?: string[]; importance?: number }[] = [];
      try {
        extracted = await extractDurableFacts(row.content);
      } catch {
        extracted = []; // model hiccup — still mark processed so we don't loop on it
      }
      for (const m of extracted) {
        report.extracted++;
        const content = redactSecrets((m.content ?? "").trim());
        if (!content) continue;
        if (looksSecret(content)) { report.skippedSecret++; continue; }

        // Novelty: nearest existing memory by cosine (HNSW). Skip near-duplicates of known facts.
        const vec = await embedDocument(content);
        const near = await query<{ sim: number }>(
          `SELECT 1 - (embedding <=> $1::vector) AS sim FROM memories
           WHERE deleted_at IS NULL ORDER BY embedding <=> $1::vector LIMIT 1`,
          [pgvector.toSql(vec)],
        );
        const best = Number(near.rows[0]?.sim ?? 0);
        if (best >= NOVELTY_SKIP) { report.skippedKnown++; continue; }

        await insertCandidate({
          content,
          type: m.type,
          tags: (m.tags ?? []).map((t) => String(t).toLowerCase()).slice(0, 6),
          importance: clampImportance(m.importance),
          provenance: {
            sessionIds: [row.id],
            project: row.project,
            originalTime: row.created_at ? new Date(row.created_at).toISOString() : null,
            snippet: row.content.slice(0, 200),
          },
          novelty: 1 - best,
        });
        report.candidates++;
      }
      await query(`UPDATE session_log SET processed_at = now() WHERE id = $1`, [row.id]);
    }

    await markLastRun("reflect", new Date().toISOString());
    return report;
  } finally {
    running = false;
  }
}
