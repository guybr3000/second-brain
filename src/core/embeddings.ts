// Local embeddings via Ollama. nomic-embed-text expects task-specific prefixes:
//   - documents (stored memories): "search_document: <text>"
//   - queries (search input):      "search_query: <text>"
// The raw content is stored unprefixed; only the embedded text carries the prefix.
import { Ollama } from "ollama";
import { config } from "./config.js";

const ollama = new Ollama({ host: config.ollamaUrl });

const usesNomicPrefix = config.embedModel.startsWith("nomic-embed");

function withPrefix(text: string, kind: "document" | "query"): string {
  if (!usesNomicPrefix) return text;
  return kind === "document" ? `search_document: ${text}` : `search_query: ${text}`;
}

async function embedRaw(input: string): Promise<number[]> {
  const res = await ollama.embed({ model: config.embedModel, input, keep_alive: -1 });
  const vec = res.embeddings?.[0];
  if (!vec || vec.length === 0) {
    throw new Error(`Ollama returned no embedding (model=${config.embedModel}). Is it pulled and running?`);
  }
  if (vec.length !== config.embedDim) {
    throw new Error(
      `Embedding dim mismatch: model returned ${vec.length}, expected EMBED_DIM=${config.embedDim}. ` +
        `Update EMBED_DIM and db schema vector(<dim>) to match the model, then re-embed.`,
    );
  }
  return vec;
}

export function embedDocument(text: string): Promise<number[]> {
  return embedRaw(withPrefix(text, "document"));
}

export function embedQuery(text: string): Promise<number[]> {
  return embedRaw(withPrefix(text, "query"));
}
