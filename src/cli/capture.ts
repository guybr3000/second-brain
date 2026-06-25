// Session-capture hook for Claude Code / Codex (Stop or SessionEnd). Reads the hook JSON from
// stdin, condenses the session's user prompts from the transcript, redacts secrets, and stores a
// single session_log row for the nightly reflect job to mine. FAILS OPEN: any error exits 0 with
// no output so it never blocks ending a session. This hook is OPT-IN — it does nothing unless
// registered in settings.json (see README).
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { query } from "../core/db.js";
import { redactSecrets } from "../core/secrets.js";

const MAX_BLOCKS = 40; // most recent user text blocks to keep
const MAX_CHARS = 8000; // cap stored content

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

// Extract plain text from a transcript message's content (string or content-block array).
function textOf(message: any): string {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n");
  return "";
}

async function main() {
  const raw = await readStdin();
  let hook: any = {};
  try { hook = JSON.parse(raw); } catch { return; }
  const transcriptPath: string = hook.transcript_path || hook.transcriptPath || "";
  const cwd: string = hook.cwd || "";
  if (!transcriptPath) return;

  let lines: string[];
  try {
    lines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean);
  } catch {
    return; // transcript unreadable — nothing to capture
  }

  // Collect genuine user prompts (skip tool-result blocks, which textOf already drops).
  const prompts: string[] = [];
  for (const line of lines) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.type !== "user") continue;
    const t = textOf(obj.message).trim();
    // Skip our own injected recall context and command stdout noise.
    if (!t || t.startsWith("Relevant memories from the user's second brain")) continue;
    prompts.push(t);
  }
  if (!prompts.length) return;

  let content = prompts.slice(-MAX_BLOCKS).join("\n---\n");
  content = redactSecrets(content);
  if (content.length > MAX_CHARS) content = content.slice(-MAX_CHARS);

  const project = cwd ? basename(cwd) : null;
  const agent = process.env.SECOND_BRAIN_AGENT || "claude";
  try {
    await query(
      `INSERT INTO session_log (agent, project, content, metadata)
       VALUES ($1, $2, $3, $4)`,
      [agent, project, content, JSON.stringify({ session_id: hook.session_id ?? null, prompts: prompts.length })],
    );
  } catch {
    /* fail open */
  }
}

main().catch(() => {}).finally(() => process.exit(0));
