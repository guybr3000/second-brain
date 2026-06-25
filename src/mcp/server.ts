// MCP stdio server exposing the Second Brain to Claude. Registered via:
//   claude mcp add --scope user second-brain -- node <abs>/dist/mcp/server.js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  saveMemory,
  searchMemory,
  listMemories,
  getMemory,
  updateMemory,
  deleteMemory,
  findDuplicates,
  stats,
} from "../core/memory.js";
import { distillAndSave } from "../core/distill.js";
import { rerankMemories } from "../core/rerank.js";
import { linkMemories, getLinks } from "../core/links.js";
import { dream } from "../core/dream.js";
import { reflect } from "../core/reflect.js";
import { forget } from "../core/forget.js";
import { listCandidates, approveCandidate, rejectCandidate } from "../core/candidates.js";
import { freeze } from "../core/freeze.js";

const TYPE = z.enum(["user", "feedback", "project", "reference", "note"]);
const RELATION = z.enum(["related", "supersedes", "refines", "derived_from", "duplicate_of"]);

const server = new McpServer({ name: "second-brain", version: "0.1.0" });

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

server.registerTool(
  "save_memory",
  {
    title: "Save a memory",
    description:
      "Store a durable memory (fact, preference, decision, context). Embedded for semantic recall. " +
      "Identical content is deduplicated. Use a clear, self-contained statement.",
    inputSchema: {
      content: z.string().describe("The memory text — a clear, standalone statement."),
      type: TYPE.optional().describe("user | feedback | project | reference | note (default note)"),
      tags: z.array(z.string()).optional().describe("Short lowercase keywords"),
      source: z.string().optional().describe("Origin: project name, session id, file, etc."),
      importance: z.number().int().min(1).max(5).optional().describe("1-5 (default 3)"),
      metadata: z.record(z.unknown()).optional(),
    },
  },
  async (args) => {
    const { memory, deduped } = await saveMemory(args);
    return json({ ok: true, deduped, memory });
  },
);

server.registerTool(
  "search_memory",
  {
    title: "Search memories",
    description:
      "Retrieve memories by meaning (semantic) fused with keyword match, then boosted by " +
      "importance/recency/access and (optionally) the link graph. Use this to recall what you " +
      "know before answering. Returns ranked hits with scores.",
    inputSchema: {
      query: z.string().describe("Natural-language query or keywords"),
      limit: z.number().int().min(1).max(50).optional().describe("Max results (default 8)"),
      mode: z.enum(["hybrid", "semantic", "keyword"]).optional().describe("Default hybrid"),
      type: TYPE.optional(),
      tags: z.array(z.string()).optional().describe("Only memories containing ALL these tags"),
      source: z.string().optional(),
      minImportance: z.number().int().min(1).max(5).optional(),
      graph: z.boolean().optional().describe("Boost memories linked to the top hits (1-hop)"),
      rerank: z.boolean().optional().describe("Re-rank results with the local LLM (slower, higher quality)"),
    },
  },
  async (args) => {
    const { rerank, ...opts } = args;
    let hits = await searchMemory({ ...opts, excludeSuperseded: true });
    if (rerank) hits = await rerankMemories(opts.query, hits, opts.limit ?? hits.length);
    return json({ count: hits.length, hits });
  },
);

server.registerTool(
  "list_memories",
  {
    title: "List memories",
    description: "List recent memories with optional filters (no semantic search). Newest first.",
    inputSchema: {
      type: TYPE.optional(),
      tags: z.array(z.string()).optional(),
      source: z.string().optional(),
      minImportance: z.number().int().min(1).max(5).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
    },
  },
  async (args) => json(await listMemories(args)),
);

server.registerTool(
  "get_memory",
  {
    title: "Get a memory by id",
    description: "Fetch a single memory by its UUID.",
    inputSchema: { id: z.string().describe("Memory UUID") },
  },
  async ({ id }) => {
    const m = await getMemory(id);
    return m ? json(m) : text(`No memory found with id ${id}`);
  },
);

server.registerTool(
  "update_memory",
  {
    title: "Update a memory",
    description: "Patch fields of an existing memory. Changing content re-embeds it.",
    inputSchema: {
      id: z.string(),
      content: z.string().optional(),
      type: TYPE.optional(),
      tags: z.array(z.string()).optional(),
      source: z.string().nullable().optional(),
      importance: z.number().int().min(1).max(5).optional(),
      metadata: z.record(z.unknown()).optional(),
    },
  },
  async ({ id, ...patch }) => {
    const m = await updateMemory(id, patch);
    return m ? json(m) : text(`No memory found with id ${id}`);
  },
);

server.registerTool(
  "delete_memory",
  {
    title: "Delete a memory",
    description: "Soft-delete a memory by id (kept in DB, excluded from all results).",
    inputSchema: { id: z.string() },
  },
  async ({ id }) => text((await deleteMemory(id)) ? `Deleted ${id}` : `No memory found with id ${id}`),
);

server.registerTool(
  "find_duplicates",
  {
    title: "Find duplicate memories",
    description: "Find pairs of memories with near-identical meaning (cosine similarity >= threshold).",
    inputSchema: {
      threshold: z.number().min(0).max(1).optional().describe("Default 0.95"),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ threshold, limit }) => json(await findDuplicates(threshold ?? 0.95, limit ?? 50)),
);

server.registerTool(
  "distill_text",
  {
    title: "Distill text into memories",
    description:
      "Extract atomic, reusable memories from a block of raw text (notes, transcript, doc) using a " +
      "local model, then save them. Returns what was saved.",
    inputSchema: {
      text: z.string().describe("Raw text to distill"),
      source: z.string().optional().describe("Label for provenance"),
    },
  },
  async ({ text: raw, source }) => json(await distillAndSave(raw, source)),
);

server.registerTool(
  "memory_stats",
  {
    title: "Memory stats",
    description: "Counts of stored memories by type, total tags, and last-created timestamp.",
    inputSchema: {},
  },
  async () => json(await stats()),
);

server.registerTool(
  "link_memories",
  {
    title: "Link two memories",
    description:
      "Create a typed edge between two memories (the knowledge graph). Use 'related' for general " +
      "association, 'supersedes' when one replaces another, 'refines'/'derived_from' for derivations, " +
      "'duplicate_of' for near-duplicates. Symmetric relations are stored once.",
    inputSchema: {
      source: z.string().describe("Source memory UUID"),
      target: z.string().describe("Target memory UUID"),
      relation: RELATION.optional().describe("Default 'related'"),
      weight: z.number().optional().describe("Strength 0..1 (default 1)"),
    },
  },
  async ({ source, target, relation, weight }) => {
    const link = await linkMemories({ source, target, relation, weight });
    return json({ ok: true, link });
  },
);

server.registerTool(
  "related_memories",
  {
    title: "Get linked memories",
    description: "List the memories directly linked to a given memory, with relation and direction.",
    inputSchema: {
      id: z.string().describe("Memory UUID"),
      limit: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ id, limit }) => {
    const neighbors = await getLinks(id);
    return json(limit ? neighbors.slice(0, limit) : neighbors);
  },
);

server.registerTool(
  "dream",
  {
    title: "Run a dreaming pass",
    description:
      "Consolidate the memory store: take a safety snapshot, merge near-duplicates, refine wording, " +
      "and auto-link related memories. Returns a report of what changed. May take a while (uses the local model).",
    inputSchema: {},
  },
  async () => json(await dream()),
);

server.registerTool(
  "freeze",
  {
    title: "Snapshot the database (Brain-Freeze)",
    description: "Create a point-in-time snapshot of the whole memory database to disk. Returns the snapshot record.",
    inputSchema: {},
  },
  async () => json(await freeze("manual")),
);

server.registerTool(
  "review_candidates",
  {
    title: "List candidate memories awaiting review",
    description:
      "List pending candidate memories proposed by the reflect job (from captured sessions). Review " +
      "them, then promote the good ones with promote_candidate or discard with reject_candidate.",
    inputSchema: {
      status: z.enum(["pending", "approved", "rejected"]).optional().describe("Default pending"),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ status, limit }) => json(await listCandidates(status ?? "pending", limit ?? 100)),
);

server.registerTool(
  "promote_candidate",
  {
    title: "Promote a candidate memory",
    description: "Approve a pending candidate (optionally editing it) — it becomes a real, searchable memory.",
    inputSchema: {
      id: z.string().describe("Candidate id"),
      content: z.string().optional().describe("Override the content before saving"),
      type: TYPE.optional(),
      tags: z.array(z.string()).optional(),
      importance: z.number().int().min(1).max(5).optional(),
    },
  },
  async ({ id, ...overrides }) => {
    const res = await approveCandidate(id, overrides);
    return res ? json({ ok: true, ...res }) : text(`No pending candidate with id ${id}`);
  },
);

server.registerTool(
  "reject_candidate",
  {
    title: "Reject a candidate memory",
    description: "Discard a pending candidate so it is not promoted.",
    inputSchema: { id: z.string().describe("Candidate id") },
  },
  async ({ id }) => text((await rejectCandidate(id)) ? `Rejected ${id}` : `No pending candidate with id ${id}`),
);

server.registerTool(
  "reflect",
  {
    title: "Run a reflect pass",
    description:
      "Mine captured sessions into candidate memories for review (does not promote anything). " +
      "Returns a report. Uses the local model, so it may take a while.",
    inputSchema: {},
  },
  async () => json(await reflect()),
);

server.registerTool(
  "forget",
  {
    title: "Run a forget pass",
    description:
      "Keep the store small: take a safety snapshot, auto-supersede + archive contradicted memories, " +
      "and archive old/low-value/rarely-recalled ones (never user-type or importance≥4). Reversible " +
      "(archived, not deleted; un-archives on access). Returns a report.",
    inputSchema: {},
  },
  async () => json(await forget()),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Note: do not write to stdout — it's the MCP transport. Logs go to stderr.
  console.error("second-brain MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
