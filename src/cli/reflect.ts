// Manual trigger for the reflect pass: mine captured sessions into candidate memories.
// Flags: --min-length=<n> (only mine sessions with content >= n chars),
//        --limit=<n> (max sessions this run; default = reflect.batch setting).
import { reflect, type ReflectOptions } from "../core/reflect.js";

function argNum(flag: string): number | undefined {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (!hit) return undefined;
  const n = Number(hit.split("=")[1]);
  return Number.isFinite(n) ? n : undefined;
}

const opts: ReflectOptions = { minLength: argNum("--min-length"), limit: argNum("--limit") };

reflect(opts)
  .then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  })
  .catch((e) => {
    console.error("reflect failed:", (e as Error).message);
    process.exit(1);
  });
