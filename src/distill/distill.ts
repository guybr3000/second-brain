// CLI: distill raw text into atomic memories and save them.
// Usage:
//   npm run distill -- path/to/notes.txt        (distill a file)
//   echo "some text" | npm run distill          (distill stdin)
//   npm run distill -- --source "meeting" file.txt
import { readFile } from "node:fs/promises";
import { distillAndSave } from "../core/distill.js";
import { close } from "../core/db.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const args = process.argv.slice(2);
  let source: string | undefined;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--source") source = args[++i];
    else files.push(args[i]);
  }

  let text: string;
  if (files.length) {
    text = (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n\n");
    source ??= files.join(", ");
  } else {
    text = await readStdin();
  }

  if (!text.trim()) {
    console.error("No input text (pass a file path or pipe text via stdin).");
    process.exitCode = 1;
    return;
  }

  console.error("Distilling with local model… this can take a moment.");
  const r = await distillAndSave(text, source);
  console.log(`Extracted ${r.extractedCount}, saved ${r.saved.length} (${r.dedupedCount} deduped).\n`);
  for (const m of r.saved) {
    console.log(`• [${m.type}] ${m.content}  ${m.tags.length ? "#" + m.tags.join(" #") : ""}`);
  }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(close);
