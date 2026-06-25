// Import a ChatGPT data export (the conversations*.json files from a "Export data" archive)
// into the Second Brain as BACKDATED session_log rows for the reflect job to mine.
//
// Only USER-authored turns are kept — that is where durable personal/project facts live;
// the assistant's (mostly ephemeral) output is skipped. Secrets are redacted. Each row's
// created_at is the conversation's original timestamp, so recency ranking and decay treat
// imported history by when it actually happened. Nothing becomes a memory here: rows are
// mined by `reflect` into the review queue, where you approve them.
//
// Dry-run by default; pass --commit to write. Idempotent by conversation id (safe to re-run).
//
//   npm run import:chatgpt -- --dir=ingest/extracted            # preview
//   npm run import:chatgpt -- --dir=ingest/extracted --commit   # write
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { query } from "../core/db.js";
import { redactSecrets } from "../core/secrets.js";

const MAX_CHARS = 8000; // cap stored content per conversation (head — context is stated early)
const SUBSTANTIAL = 500; // length at/above which a conversation is "substantial" (mined first)
// Personal nuggets buried in ChatGPT's custom-instruction context (e.g. location, timezone).
const PERSONAL_RE = /the user'?s (location|timezone|name)\b/i;
const PROFILE_CID = "__chatgpt_profile__";

interface MsgNode {
  message?: {
    author?: { role?: string };
    content?: { content_type?: string; parts?: unknown[]; user_profile?: string; user_instructions?: string };
    metadata?: { is_visually_hidden_from_conversation?: boolean };
  };
  parent?: string | null;
}
interface Convo {
  title?: string;
  create_time?: number;
  update_time?: number;
  id?: string;
  conversation_id?: string;
  mapping?: Record<string, MsgNode>;
  current_node?: string;
}

function arg(flag: string): string | undefined {
  const hit = process.argv.find((a) => a === flag || a.startsWith(`${flag}=`));
  if (!hit) return undefined;
  return hit.includes("=") ? hit.split("=").slice(1).join("=") : "";
}

function textOf(content: NonNullable<MsgNode["message"]>["content"] | undefined): string {
  if (!content) return "";
  if (content.content_type === "text" || content.content_type === "multimodal_text")
    return (content.parts || []).filter((p: unknown) => typeof p === "string").join("\n");
  return "";
}

// Canonical linear thread: the version the user kept = walk parents up from current_node, reverse.
function canonicalPath(c: Convo): MsgNode[] {
  const mapping = c.mapping || {};
  const out: MsgNode[] = [];
  let id: string | null | undefined = c.current_node;
  const seen = new Set<string>();
  while (id && mapping[id] && !seen.has(id)) {
    seen.add(id);
    out.push(mapping[id]);
    id = mapping[id].parent;
  }
  return out.reverse();
}

interface Row { cid: string; title: string; content: string; created: Date; len: number }

async function main(): Promise<void> {
  const dir = arg("--dir") || "ingest/extracted";
  const commit = arg("--commit") !== undefined;

  const files = readdirSync(dir).filter((f) => /^conversations.*\.json$/.test(f)).sort();
  if (!files.length) {
    console.error(`No conversations*.json found in ${dir}`);
    process.exit(1);
  }
  let convos: Convo[] = [];
  for (const f of files) convos = convos.concat(JSON.parse(readFileSync(join(dir, f), "utf8")) as Convo[]);

  // Idempotency: skip conversations already imported.
  const existing = new Set<string>();
  const seen = await query<{ cid: string }>(
    `SELECT metadata->>'conversation_id' AS cid FROM session_log
     WHERE agent = 'chatgpt' AND metadata->>'conversation_id' IS NOT NULL`,
  );
  for (const r of seen.rows) existing.add(r.cid);

  const profileLines = new Set<string>();
  let profileTime: number | undefined;
  const rows: Row[] = [];
  let skippedNoUser = 0;
  let skippedExisting = 0;

  for (const c of convos) {
    const cid = c.conversation_id || c.id || "";

    // Personal nuggets from custom-instruction context (scan all nodes, not just the path).
    for (const node of Object.values(c.mapping || {})) {
      const ct = node.message?.content?.content_type;
      if (ct !== "user_editable_context") continue;
      const blob = [node.message?.content?.user_profile, node.message?.content?.user_instructions]
        .filter(Boolean)
        .join("\n");
      for (const line of blob.split("\n")) {
        const t = line.trim();
        if (PERSONAL_RE.test(t)) {
          profileLines.add(t.slice(0, 160));
          profileTime ??= c.create_time;
        }
      }
    }

    // User-authored turns from the canonical path.
    const userTurns: string[] = [];
    for (const node of canonicalPath(c)) {
      const m = node.message;
      if (!m || m.author?.role !== "user") continue;
      if (m.metadata?.is_visually_hidden_from_conversation) continue;
      const t = textOf(m.content).trim();
      if (t) userTurns.push(t);
    }
    if (!userTurns.length) {
      skippedNoUser++;
      continue;
    }
    if (cid && existing.has(cid)) {
      skippedExisting++;
      continue;
    }

    let content = redactSecrets(`# ${c.title || "(untitled)"}\n${userTurns.join("\n---\n")}`);
    if (content.length > MAX_CHARS) content = content.slice(0, MAX_CHARS);
    const created = new Date((c.create_time || c.update_time || Date.now() / 1000) * 1000);
    rows.push({ cid, title: c.title || "(untitled)", content, created, len: content.length });
  }

  // One synthetic row for the account profile (location/timezone), backdated to first sighting.
  if (profileLines.size && !existing.has(PROFILE_CID)) {
    const content = "ChatGPT account profile (from custom instructions):\n" + [...profileLines].join("\n");
    rows.push({
      cid: PROFILE_CID,
      title: "ChatGPT profile",
      content,
      created: new Date((profileTime || Date.now() / 1000) * 1000),
      len: content.length,
    });
  }

  const substantial = rows.filter((r) => r.len >= SUBSTANTIAL).length;
  const dates = rows.map((r) => r.created.getTime());
  const range = dates.length
    ? `${new Date(Math.min(...dates)).toISOString().slice(0, 10)} -> ${new Date(Math.max(...dates)).toISOString().slice(0, 10)}`
    : "-";
  console.log(`Files             : ${files.length}`);
  console.log(`Conversations     : ${convos.length}`);
  console.log(`Skipped (no user) : ${skippedNoUser}`);
  console.log(`Skipped (already) : ${skippedExisting}`);
  console.log(`To import         : ${rows.length}  (substantial >=${SUBSTANTIAL} chars: ${substantial})`);
  console.log(`Profile nuggets   : ${profileLines.size ? [...profileLines].join(" | ") : "(none)"}`);
  console.log(`Backdate range    : ${range}`);

  if (!commit) {
    console.log("\nDRY RUN — nothing written. Re-run with --commit to insert.");
    process.exit(0);
  }

  let inserted = 0;
  for (const r of rows) {
    await query(
      `INSERT INTO session_log (agent, project, content, metadata, created_at)
       VALUES ('chatgpt', NULL, $1, $2, $3)`,
      [r.content, JSON.stringify({ conversation_id: r.cid, title: r.title, source: "chatgpt-export" }), r.created],
    );
    inserted++;
  }
  console.log(`\nInserted ${inserted} backdated session_log rows (agent=chatgpt).`);
  console.log(`Next: mine the substantial ones with  npm run reflect -- --min-length=${SUBSTANTIAL} --limit=9999`);
  process.exit(0);
}

main().catch((e) => {
  console.error("import failed:", (e as Error).message);
  process.exit(1);
});
