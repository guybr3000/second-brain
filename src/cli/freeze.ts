// Manually snapshot the database and prune old snapshots: `npm run freeze [retentionDays]`.
import { freeze, pruneSnapshots } from "../core/freeze.js";
import { close } from "../core/db.js";

const retentionDays = Number(process.argv[2] ?? 7);

freeze("manual")
  .then(async (snap) => {
    console.log(`Snapshot created: ${snap.filename} (${(snap.size_bytes / 1024).toFixed(1)} KiB)`);
    const removed = await pruneSnapshots(retentionDays);
    if (removed) console.log(`Pruned ${removed} snapshot(s) older than ${retentionDays} day(s).`);
  })
  .catch((err) => {
    console.error("Freeze failed:", err.message);
    process.exitCode = 1;
  })
  .finally(close);
