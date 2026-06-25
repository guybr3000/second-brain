// "Forget" — keep the store small and current. Two reversible passes (a safety snapshot is taken
// first; memories are ARCHIVED, never hard-deleted, and un-archive on access):
//   1. Contradictions: for high-but-not-identical similar pairs, ask the local model whether they
//      contradict; if so, link newer→older as `supersedes` and archive the older one.
//   2. Decay: archive old, low-importance, rarely-recalled, sparsely-linked memories (never
//      type=user or importance≥4). A module-level guard prevents overlapping runs.
import { Ollama } from "ollama";
import { config } from "./config.js";
import { query } from "./db.js";
import { archiveMemory } from "./memory.js";
import { linkMemories } from "./links.js";
import { freeze } from "./freeze.js";
import { getSettings, markLastRun } from "./settings.js";

const ollama = new Ollama({ host: config.ollamaUrl });
let running = false;

const CONTRA_MIN = 0.8; // similarity window to consider for contradiction (below merge threshold)
const CONTRA_MAX = 0.92;
const MAX_CONTRA = 30; // cap LLM contradiction checks per run

export interface ForgetReport {
  contradictions: number;
  supersededArchived: number;
  decayedArchived: number;
  snapshot: string | null;
}

const CONTRA_PROMPT = `Do these two statements directly CONTRADICT each other (they cannot both be
true at the same time)? Differences in detail, scope, or topic are NOT contradictions. Output ONLY
JSON: {"contradict": boolean}.`;

async function contradicts(a: string, b: string): Promise<boolean> {
  try {
    const res = await ollama.chat({
      model: config.distillModel,
      format: "json",
      think: false,
      keep_alive: "10m",
      options: { temperature: 0 },
      messages: [
        { role: "system", content: CONTRA_PROMPT },
        { role: "user", content: `(A) ${a}\n(B) ${b}` },
      ],
    } as Parameters<typeof ollama.chat>[0]);
    return !!(JSON.parse(res.message.content) as { contradict?: boolean }).contradict;
  } catch {
    return false; // model hiccup ⇒ treat as non-contradiction (do nothing)
  }
}

export async function forget(): Promise<ForgetReport> {
  if (running) throw new Error("a forget pass is already in progress");
  running = true;
  const s = (await getSettings()).forget;
  const report: ForgetReport = { contradictions: 0, supersededArchived: 0, decayedArchived: 0, snapshot: null };
  try {
    try {
      const snap = await freeze("pre-forget");
      report.snapshot = snap.filename;
    } catch {
      report.snapshot = null; // don't abort if Docker/pg_dump is unavailable
    }

    // 1. Contradictions → supersede + archive the older one.
    if (s.contradictions) {
      const pairs = await query<{ a_id: string; b_id: string; a_c: string; b_c: string; a_t: string; b_t: string }>(
        `SELECT a.id AS a_id, b.id AS b_id, a.content AS a_c, b.content AS b_c,
                a.created_at AS a_t, b.created_at AS b_t, 1 - (a.embedding <=> b.embedding) AS sim
         FROM memories a JOIN memories b ON a.id < b.id
         WHERE a.deleted_at IS NULL AND b.deleted_at IS NULL
           AND a.archived_at IS NULL AND b.archived_at IS NULL
           AND 1 - (a.embedding <=> b.embedding) BETWEEN $1 AND $2
         ORDER BY sim DESC LIMIT $3`,
        [CONTRA_MIN, CONTRA_MAX, MAX_CONTRA],
      );
      for (const p of pairs.rows) {
        if (!(await contradicts(p.a_c, p.b_c))) continue;
        const [newer, older] = new Date(p.a_t) >= new Date(p.b_t) ? [p.a_id, p.b_id] : [p.b_id, p.a_id];
        await linkMemories({ source: newer, target: older, relation: "supersedes", auto: true, metadata: { via: "forget-contradiction" } });
        if (await archiveMemory(older)) report.supersededArchived++;
        report.contradictions++;
      }
    }

    // 2. Decay: archive old, low-value, sparsely-linked memories. Never user-type or importance ≥ 4.
    const decay = await query<{ id: string }>(
      `SELECT m.id FROM memories m
       LEFT JOIN memory_links l ON l.source_id = m.id OR l.target_id = m.id
       WHERE m.deleted_at IS NULL AND m.archived_at IS NULL
         AND m.type <> 'user' AND m.importance <= 2
         AND m.created_at < now() - ($1 || ' days')::interval
         AND (m.accessed_at IS NULL OR m.accessed_at < now() - ($1 || ' days')::interval)
         AND m.access_count <= 1
       GROUP BY m.id HAVING count(l.id) < 2
       LIMIT $2`,
      [String(s.staleDays), s.maxArchive],
    );
    for (const r of decay.rows) {
      if (await archiveMemory(r.id)) report.decayedArchived++;
    }

    await markLastRun("forget", new Date().toISOString());
    return report;
  } finally {
    running = false;
  }
}
