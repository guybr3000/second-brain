// Central configuration, loaded from .env (and process.env). Imported by every entrypoint.
// Load .env from the project root by absolute path so it works no matter the cwd
// (e.g. when Claude Code spawns the MCP server from an arbitrary directory).
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
loadEnv({ path: join(projectRoot, ".env") });

export { projectRoot };

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://brain:brain@localhost:5432/second_brain",
  ollamaUrl: process.env.OLLAMA_URL ?? "http://localhost:11434",
  embedModel: process.env.EMBED_MODEL ?? "nomic-embed-text",
  embedDim: Number(process.env.EMBED_DIM ?? 768),
  distillModel: process.env.DISTILL_MODEL ?? "qwen3:8b",
  apiPort: Number(process.env.API_PORT ?? 8088),
  recall: {
    limit: Number(process.env.RECALL_LIMIT ?? 5),
    minScore: Number(process.env.RECALL_MIN_SCORE ?? 0),
    maxChars: Number(process.env.RECALL_MAX_CHARS ?? 1200),
  },
  // Default ranking weights applied on top of the RRF relevance score (normalized to [0,1]).
  // The UI can override these live via app_settings (see settings.ts getRanking/updateRanking).
  ranking: {
    wImportance: Number(process.env.RANK_W_IMPORTANCE ?? 0.1), // boost by importance (1-5)
    wRecency: Number(process.env.RANK_W_RECENCY ?? 0.1), // boost newer memories
    wAccess: Number(process.env.RANK_W_ACCESS ?? 0.05), // boost frequently recalled memories
    halfLifeDays: Number(process.env.RANK_HALFLIFE_DAYS ?? 90), // recency decay half-life
    graphBoost: Number(process.env.RANK_GRAPH_BOOST ?? 0.15), // fraction of a hit's score lent to neighbors
  },
  // Postgres credentials for pg_dump/pg_restore (run inside the Docker container).
  pg: {
    container: process.env.PG_CONTAINER ?? "second-brain-db",
    user: process.env.POSTGRES_USER ?? "brain",
    db: process.env.POSTGRES_DB ?? "second_brain",
  },
  snapshotDir: process.env.SNAPSHOT_DIR ?? join(projectRoot, "snapshots"),
};

export { required };
