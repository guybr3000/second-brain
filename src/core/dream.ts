// "Dreaming" — a fully-automatic consolidation pass over the memory store. Steps:
//   1. Take a safety snapshot (the pass is destructive).
//   2. Compress near-duplicate clusters: synthesize one refined memory via the local chat model,
//      link it to its sources (derived_from), soft-delete the originals.
//   3. Refine a bounded number of low-quality surviving memories.
//   4. Auto-link memories that have few/no edges to their nearest neighbors.
// Every run is logged to the dream_runs table. A module-level guard prevents overlap.
import { Ollama } from "ollama";
import { config } from "./config.js";
import { query } from "./db.js";
import { findDuplicates, getMemory, saveMemory, updateMemory, deleteMemory, type Memory } from "./memory.js";
import { linkMemories, autoLinkMemory } from "./links.js";
import { freeze } from "./freeze.js";
import { getSettings, markLastRun } from "./settings.js";

const ollama = new Ollama({ host: config.ollamaUrl });

let running = false;

export interface DreamReport {
  merged: number; // clusters merged into a synthesized memory
  deleted: number; // originals soft-deleted by merging
  refined: number; // memories rewritten for clarity
  linksCreated: number; // related-links created by auto-linking
  snapshot: string | null; // pre-dream snapshot filename
  clusters: { newId: string; sources: string[]; size: number }[];
}

// Union-find over duplicate pairs → clusters of memory ids.
function cluster(pairs: { a: string; b: string }[]): string[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(x) !== root) { const next = parent.get(x)!; parent.set(x, root); x = next; }
    return root;
  };
  const union = (a: string, b: string) => { parent.set(find(a), find(b)); };
  for (const { a, b } of pairs) union(a, b);
  const groups = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const r = find(id);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(id);
  }
  return [...groups.values()].filter((g) => g.length >= 2);
}

const MERGE_PROMPT = `You merge several overlapping MEMORY statements into ONE.
Rules:
- Output ONLY JSON: {"content": string}
- The merged content is a single, clear, self-contained statement that preserves every distinct
  fact from the inputs. Resolve contradictions in favor of the most recent/specific. Do not add
  information that isn't present. Be concise; no preamble.`;

async function mergeCluster(memories: Memory[]): Promise<string> {
  const numbered = memories.map((m, i) => `(${i + 1}) ${m.content}`).join("\n");
  const res = await ollama.chat({
    model: config.distillModel,
    format: "json",
    think: false, // Qwen3 otherwise emits a long reasoning trace (~2min/call vs ~7s)
    keep_alive: "10m",
    options: { temperature: 0 },
    messages: [
      { role: "system", content: MERGE_PROMPT },
      { role: "user", content: numbered },
    ],
  } as Parameters<typeof ollama.chat>[0]);
  const parsed = JSON.parse(res.message.content) as { content?: string };
  const content = (parsed.content ?? "").trim();
  if (!content) throw new Error("merge produced empty content");
  return content;
}

const REFINE_PROMPT = `Rewrite this MEMORY to be clearer and more concise WITHOUT losing any
information. Output ONLY JSON: {"content": string}. If it is already good, return it unchanged.`;

async function refineOne(content: string): Promise<string> {
  const res = await ollama.chat({
    model: config.distillModel,
    format: "json",
    think: false,
    keep_alive: "10m",
    options: { temperature: 0 },
    messages: [
      { role: "system", content: REFINE_PROMPT },
      { role: "user", content },
    ],
  } as Parameters<typeof ollama.chat>[0]);
  const parsed = JSON.parse(res.message.content) as { content?: string };
  return (parsed.content ?? "").trim();
}

function mostCommon<T>(xs: T[]): T {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

export async function dream(): Promise<DreamReport> {
  if (running) throw new Error("a dream is already in progress");
  running = true;

  const settings = (await getSettings()).dream;
  const runRes = await query<{ id: string }>(
    `INSERT INTO dream_runs (status) VALUES ('running') RETURNING id`,
  );
  const runId = runRes.rows[0].id;
  const report: DreamReport = {
    merged: 0, deleted: 0, refined: 0, linksCreated: 0, snapshot: null, clusters: [],
  };

  try {
    // 1. Safety snapshot.
    try {
      const snap = await freeze("pre-dream");
      report.snapshot = snap.filename;
    } catch (e) {
      // Don't abort the whole pass if Docker/pg_dump is unavailable; just note it.
      report.snapshot = null;
    }

    // 2. Compress near-duplicate clusters.
    const dupes = await findDuplicates(settings.mergeThreshold, 200);
    const clusters = cluster(dupes.map((d) => ({ a: d.a.id, b: d.b.id })));
    for (const ids of clusters) {
      const members = (await Promise.all(ids.map((id) => getMemory(id)))).filter(Boolean) as Memory[];
      if (members.length < 2) continue; // some may have been merged already
      let mergedContent: string;
      try {
        mergedContent = await mergeCluster(members);
      } catch {
        continue; // skip a cluster the model couldn't merge
      }
      const tags = [...new Set(members.flatMap((m) => m.tags))];
      const { memory: synth } = await saveMemory({
        content: mergedContent,
        type: mostCommon(members.map((m) => m.type)),
        tags,
        importance: Math.max(...members.map((m) => m.importance)),
        source: "dream",
        metadata: { dreamed: true, mergedFrom: members.map((m) => m.id) },
      });
      for (const m of members) {
        if (m.id === synth.id) continue; // synthesized content may equal an existing row (dedup)
        await linkMemories({ source: synth.id, target: m.id, relation: "derived_from", auto: true });
        await deleteMemory(m.id);
        report.deleted++;
      }
      report.merged++;
      report.clusters.push({ newId: synth.id, sources: members.map((m) => m.id), size: members.length });
    }

    // 3. Refine a bounded number of long memories (lightweight quality pass).
    const longOnes = await query<Memory>(
      `SELECT id, content, type, tags, source, importance, metadata,
              created_at, updated_at, accessed_at, access_count
       FROM memories
       WHERE deleted_at IS NULL AND length(content) > 400
         AND (metadata->>'dreamed') IS DISTINCT FROM 'true'
       ORDER BY length(content) DESC LIMIT $1`,
      [settings.maxRefine],
    );
    for (const m of longOnes.rows) {
      try {
        const next = await refineOne(m.content);
        if (next && next !== m.content && next.length < m.content.length) {
          await updateMemory(m.id, { content: next });
          report.refined++;
        }
      } catch {
        /* skip */
      }
    }

    // 4. Auto-link under-connected memories to their nearest neighbors.
    const sparse = await query<{ id: string }>(
      `SELECT m.id FROM memories m
       LEFT JOIN memory_links l ON l.source_id = m.id OR l.target_id = m.id
       WHERE m.deleted_at IS NULL
       GROUP BY m.id HAVING count(l.id) < 2`,
    );
    for (const { id } of sparse.rows) {
      report.linksCreated += await autoLinkMemory(id, { k: 5, threshold: settings.linkThreshold });
    }

    await query(
      `UPDATE dream_runs SET status = 'ok', finished_at = now(), report = $2 WHERE id = $1`,
      [runId, JSON.stringify(report)],
    );
    await markLastRun("dream", new Date().toISOString());
    return report;
  } catch (e) {
    await query(
      `UPDATE dream_runs SET status = 'error', finished_at = now(), report = $2, error = $3 WHERE id = $1`,
      [runId, JSON.stringify(report), (e as Error).message],
    );
    throw e;
  } finally {
    running = false;
  }
}

export interface DreamRun {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  report: DreamReport;
  error: string | null;
}

export async function listDreamRuns(limit = 20): Promise<DreamRun[]> {
  const res = await query<DreamRun>(
    `SELECT * FROM dream_runs ORDER BY started_at DESC LIMIT $1`,
    [Math.min(limit, 100)],
  );
  return res.rows;
}
