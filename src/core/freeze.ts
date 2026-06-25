// "Brain-Freeze" — point-in-time DB snapshots. The database runs in Docker, so we snapshot it
// with `docker exec <container> pg_dump -Fc` (custom format) and gzip the stream to disk. The
// manifest lives in the snapshots table; the .dump.gz files live under config.snapshotDir.
import { spawn } from "node:child_process";
import { createWriteStream, createReadStream } from "node:fs";
import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createGzip, createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";
import { query } from "./db.js";

export interface Snapshot {
  id: string;
  filename: string;
  size_bytes: number;
  reason: string;
  created_at: string;
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function ensureDir(): Promise<void> {
  await mkdir(config.snapshotDir, { recursive: true });
}

// Run `docker exec` and resolve when the child exits 0; collects stderr for diagnostics.
function dockerExec(args: string[], onStdout?: (proc: ReturnType<typeof spawn>) => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    const proc = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("error", reject);
    const piping = onStdout ? onStdout(proc) : Promise.resolve();
    proc.on("close", (code) => {
      piping
        .then(() => (code === 0 ? resolve() : reject(new Error(`docker exited ${code}: ${stderr.slice(0, 500)}`))))
        .catch(reject);
    });
  });
}

export async function freeze(reason: "manual" | "scheduled" | "pre-dream" | "pre-forget" = "manual"): Promise<Snapshot> {
  await ensureDir();
  const filename = `brain-${stamp()}.dump.gz`;
  const filepath = join(config.snapshotDir, filename);

  await dockerExec(
    ["exec", config.pg.container, "pg_dump", "-U", config.pg.user, "-d", config.pg.db, "-Fc"],
    (proc) => pipeline(proc.stdout!, createGzip(), createWriteStream(filepath)),
  );

  const { size } = await stat(filepath);
  const res = await query<Snapshot>(
    `INSERT INTO snapshots (filename, size_bytes, reason) VALUES ($1, $2, $3) RETURNING *`,
    [filename, size, reason],
  );
  return res.rows[0];
}

// Parse the timestamp embedded in a snapshot filename (brain-YYYYMMDD-HHMMSS.dump.gz).
function parseStamp(filename: string): Date | null {
  const m = filename.match(/^brain-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.dump\.gz$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number) as unknown as number[];
  return new Date(y, mo - 1, d, h, mi, s);
}

// Reconcile the manifest table with the files on disk (the filesystem is the source of truth).
// Restoring an old snapshot rolls the manifest table back, but the .dump.gz files remain; this
// re-registers any untracked files and drops rows whose files have disappeared.
export async function reconcileSnapshots(): Promise<void> {
  let files: string[];
  try {
    files = (await readdir(config.snapshotDir)).filter((f) => f.endsWith(".dump.gz"));
  } catch {
    return; // dir doesn't exist yet
  }
  const onDisk = new Set(files);
  const rows = await query<{ filename: string }>(`SELECT filename FROM snapshots`);
  const tracked = new Set(rows.rows.map((r) => r.filename));

  for (const f of files) {
    if (tracked.has(f)) continue;
    const { size } = await stat(join(config.snapshotDir, f));
    const created = parseStamp(f) ?? new Date();
    await query(
      `INSERT INTO snapshots (filename, size_bytes, reason, created_at) VALUES ($1, $2, 'recovered', $3)
       ON CONFLICT (filename) DO NOTHING`,
      [f, size, created.toISOString()],
    );
  }
  for (const r of rows.rows) {
    if (!onDisk.has(r.filename)) {
      await query(`DELETE FROM snapshots WHERE filename = $1`, [r.filename]);
    }
  }
}

export async function listSnapshots(): Promise<Snapshot[]> {
  await reconcileSnapshots();
  const res = await query<Snapshot>(`SELECT * FROM snapshots ORDER BY created_at DESC`);
  return res.rows;
}

// Delete snapshot files (and rows) older than retentionDays. Returns how many were removed.
export async function pruneSnapshots(retentionDays = 7): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const old = await query<Snapshot>(`SELECT * FROM snapshots WHERE created_at < $1`, [cutoff.toISOString()]);
  for (const s of old.rows) {
    await unlink(join(config.snapshotDir, s.filename)).catch(() => {});
  }
  if (old.rows.length) {
    await query(`DELETE FROM snapshots WHERE created_at < $1`, [cutoff.toISOString()]);
  }
  // Also sweep orphaned files on disk older than the cutoff (e.g. if a row was lost).
  try {
    const files = await readdir(config.snapshotDir);
    const known = new Set(old.rows.map((s) => s.filename));
    for (const f of files) {
      if (!f.endsWith(".dump.gz") || known.has(f)) continue;
      const fp = join(config.snapshotDir, f);
      const { mtime } = await stat(fp);
      if (mtime < cutoff) {
        const stillTracked = await query(`SELECT 1 FROM snapshots WHERE filename = $1`, [f]);
        if (!stillTracked.rows.length) await unlink(fp).catch(() => {});
      }
    }
  } catch {
    /* dir may not exist yet */
  }
  return old.rows.length;
}

export async function deleteSnapshot(id: string): Promise<boolean> {
  const res = await query<Snapshot>(`DELETE FROM snapshots WHERE id = $1 RETURNING *`, [id]);
  const s = res.rows[0];
  if (!s) return false;
  await unlink(join(config.snapshotDir, s.filename)).catch(() => {});
  return true;
}

// Restore the DB from a snapshot: gunzip the file and pipe it into pg_restore (--clean drops
// existing objects first). DESTRUCTIVE — callers must confirm. Returns nothing on success.
export async function restoreSnapshot(id: string): Promise<void> {
  const res = await query<Snapshot>(`SELECT * FROM snapshots WHERE id = $1`, [id]);
  const snap = res.rows[0];
  if (!snap) throw new Error(`No snapshot with id ${id}`);
  const filepath = join(config.snapshotDir, snap.filename);
  await stat(filepath); // throws if the file is missing

  await dockerExec(
    ["exec", "-i", config.pg.container, "pg_restore", "--clean", "--if-exists", "--no-owner",
      "-U", config.pg.user, "-d", config.pg.db],
    (proc) => pipeline(createReadStream(filepath), createGunzip(), proc.stdin!),
  );
}
