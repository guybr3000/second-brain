// Idempotently apply db/schema.sql to the database. Useful when the Docker volume
// already exists (the auto-init script only runs on a fresh volume).
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool, close } from "../core/db.js";

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(here, "..", "..", "db", "schema.sql");

async function main() {
  const sql = await readFile(schemaPath, "utf8");
  await pool.query(sql);
  console.log(`Applied schema from ${schemaPath}`);
}

main()
  .catch((err) => {
    console.error("Migration failed:", err);
    process.exitCode = 1;
  })
  .finally(close);
