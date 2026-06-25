// On-demand LLM reranking of search hits using the local chat model. This is a quality pass for
// EXPLICIT search (REST /api/search, MCP search_memory) — it is never called by the recall hook,
// which must stay within its latency budget. Fails open: on any error the original order is kept.
import { Ollama } from "ollama";
import { config } from "./config.js";
import type { SearchHit } from "./memory.js";

const ollama = new Ollama({ host: config.ollamaUrl });

const MAX_CANDIDATES = 20; // cap how many we send to the model (latency + context)

const RERANK_PROMPT = `You re-rank MEMORY snippets by how well each one answers the user's QUERY.
Output ONLY JSON: {"scores": [{"index": <int>, "score": <0..1>}, ...]} with one entry per memory.
score = relevance of that memory to the query (1 = directly answers, 0 = irrelevant). No preamble.`;

// Reorder `hits` by LLM-judged relevance to `query`. Only the first MAX_CANDIDATES are re-scored;
// any remainder keeps its original relative order and is appended. Returns at most `topN`.
export async function rerankMemories(
  query: string,
  hits: SearchHit[],
  topN = hits.length,
): Promise<SearchHit[]> {
  if (hits.length <= 1) return hits.slice(0, topN);
  const head = hits.slice(0, MAX_CANDIDATES);
  const tail = hits.slice(MAX_CANDIDATES);
  const numbered = head.map((h, i) => `(${i}) ${h.content}`).join("\n");

  try {
    // think:false is critical — Qwen3-style models otherwise emit a huge reasoning trace and a
    // single rerank takes minutes. keep_alive holds the model resident between calls.
    const chat = ollama.chat({
      model: config.distillModel,
      format: "json",
      think: false,
      keep_alive: "10m",
      options: { temperature: 0 },
      messages: [
        { role: "system", content: RERANK_PROMPT },
        { role: "user", content: `QUERY: ${query}\n\nMEMORIES:\n${numbered}` },
      ],
    } as Parameters<typeof ollama.chat>[0]);
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 45_000));
    const res = await Promise.race([chat, timeout]);
    if (!res) return hits.slice(0, topN); // fail open if the model is cold/slow
    const parsed = JSON.parse(res.message.content) as { scores?: { index: number; score: number }[] };
    const scores = parsed.scores;
    if (!Array.isArray(scores) || !scores.length) return hits.slice(0, topN);

    const scoreByIdx = new Map<number, number>();
    for (const s of scores) {
      if (typeof s?.index === "number" && typeof s?.score === "number") scoreByIdx.set(s.index, s.score);
    }
    const reordered = head
      .map((h, i) => ({ h, rs: scoreByIdx.get(i) ?? -1 }))
      .sort((a, b) => b.rs - a.rs)
      .map(({ h, rs }) => {
        if (rs >= 0) (h as SearchHit & { rerankScore?: number }).rerankScore = rs;
        return h;
      });
    return [...reordered, ...tail].slice(0, topN);
  } catch {
    return hits.slice(0, topN); // fail open — keep the signal-boosted order
  }
}
