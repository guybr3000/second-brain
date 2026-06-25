// Postgres connection pool with pgvector type registration.
//
// We register the `vector` result parser globally by OID (looked up once), rather than via
// the pool "connect" event — pg does not await async connect listeners, which would race the
// first query. Every query() awaits ensureTypes() so parsing is in place before any read.
import pg from "pg";
import pgvectorRoot from "pgvector";
import { config } from "./config.js";

const { Pool } = pg;
const { fromSql } = pgvectorRoot as { fromSql: (v: string) => number[] };

export const pool = new Pool({ connectionString: config.databaseUrl });

let typesReady: Promise<void> | null = null;

function ensureTypes(): Promise<void> {
  if (!typesReady) {
    typesReady = (async () => {
      const res = await pool.query<{ oid: number }>(
        "SELECT oid FROM pg_type WHERE typname = 'vector'",
      );
      const oid = res.rows[0]?.oid;
      if (oid) pg.types.setTypeParser(oid, (value: string) => fromSql(value));
    })();
  }
  return typesReady;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  await ensureTypes();
  return pool.query<T>(text, params as any[]);
}

export async function close(): Promise<void> {
  await pool.end();
}
