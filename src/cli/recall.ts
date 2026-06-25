// Auto-recall hook for Claude Code and Codex (UserPromptSubmit).
// Reads the hook JSON from stdin, semantically searches the second brain for the prompt,
// and prints the top memories as additionalContext. Designed to FAIL OPEN: any error,
// timeout, or empty result exits 0 with no output so it never blocks or slows a prompt.
import { config } from "../core/config.js";
import { searchMemory, type SearchHit } from "../core/memory.js";

const HARD_TIMEOUT_MS = 6000;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function emitAndExit(additionalContext?: string): never {
  if (additionalContext) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
      }),
    );
  }
  process.exit(0);
}

function format(hits: SearchHit[]): string {
  const lines = hits.map((h) => {
    const sim = h.similarity != null ? ` (sim ${h.similarity.toFixed(2)})` : "";
    const tags = h.tags.length ? ` [${h.tags.join(", ")}]` : "";
    // Prefix a short id so the agent can cite/update the memory by id.
    return `- [${h.id.slice(0, 8)}] (${h.type})${tags} ${h.content}${sim}`;
  });
  let out = "Relevant memories from the user's second brain (use if helpful; ignore if not):\n" + lines.join("\n");
  if (out.length > config.recall.maxChars) out = out.slice(0, config.recall.maxChars) + "…";
  return out;
}

// Derive a short project slug from the hook's cwd (e.g. C:\Projects\second-brain -> second-brain).
function projectSlug(cwd: string): string {
  return (cwd || "").split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";
}

async function main() {
  const raw = await readStdin();
  let prompt = "";
  let cwd = "";
  try {
    const parsed = JSON.parse(raw) as { prompt?: string; cwd?: string };
    prompt = parsed.prompt ?? "";
    cwd = parsed.cwd ?? "";
  } catch {
    prompt = raw; // tolerate non-JSON input (e.g. manual testing)
  }
  prompt = prompt.trim();
  if (prompt.length < 4) emitAndExit();

  // Over-fetch a little so the project boost can reorder before we trim to the limit.
  // Graph boost + supersede filtering are cheap and improve recall quality; rerank is NOT used
  // here (it would blow the latency budget).
  const search = searchMemory({
    query: prompt,
    limit: config.recall.limit + 5,
    mode: "hybrid",
    graph: true,
    excludeSuperseded: true,
  });
  const timeout = new Promise<SearchHit[]>((resolve) => setTimeout(() => resolve([]), HARD_TIMEOUT_MS));
  let hits = (await Promise.race([search, timeout])).filter(
    (h) => (h.similarity ?? 1) >= config.recall.minScore,
  );

  // Soft project boost: memories whose source/tags mention the current project rank higher,
  // without hiding global user/feedback memories.
  const slug = projectSlug(cwd);
  if (slug && hits.length) {
    for (const h of hits) {
      const hay = `${h.source ?? ""} ${h.tags.join(" ")}`.toLowerCase();
      if (hay.includes(slug)) h.score += 0.15;
    }
    hits.sort((a, b) => b.score - a.score);
  }
  hits = hits.slice(0, config.recall.limit);

  emitAndExit(hits.length ? format(hits) : undefined);
}

main().catch(() => emitAndExit());
