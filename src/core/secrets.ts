// Best-effort secret redaction for captured session text. Candidate memories are searchable and
// injected by the recall hook, so anything that looks like a credential must be scrubbed BEFORE it
// is stored. Conservative: over-redaction is preferable to leaking a token.
const PATTERNS: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style keys
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b[A-Fa-f0-9]{40,64}\b/g, // long hex (Gitea/API tokens; also git SHAs — safe to scrub)
  /\b(?:authorization|api[_-]?key|secret|password|passwd|token|bearer)\b\s*[:=]\s*['"]?[^\s'"]{6,}/gi, // key: value
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

// True if the text still looks like it contains a credential after redaction would apply — used to
// drop a whole candidate memory rather than risk promoting a secret.
export function looksSecret(text: string): boolean {
  return PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}
