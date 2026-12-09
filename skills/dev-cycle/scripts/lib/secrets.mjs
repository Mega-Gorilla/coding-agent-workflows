// A last look at what is about to be posted. Only strings with a fixed,
// well-known shape are looked for (decision 10 of the plan): a match stops
// the post, and a review quotes code, so anything looser would stop reviews
// that are fine. This is a backstop; what keeps secrets out is that Codex
// cannot read them in the first place.

const PATTERNS = [
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["github_fine_grained_token", /\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ["aws_access_key_id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["private_key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["openai_api_key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,}\b/],
  ["anthropic_api_key", /\bsk-ant-[A-Za-z0-9_-]{40,}\b/],
  ["slack_token", /\bxox[abeoprs]-[A-Za-z0-9-]{20,}\b/],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["stripe_live_key", /\b[rs]k_live_[0-9A-Za-z]{24,}\b/],
  ["npm_token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,}\b/],
];

// The names of the shapes found in `text`. The matched strings themselves
// are never returned, so they cannot end up in a result or a log line.
export function secretShapes(text) {
  const value = String(text ?? "");
  return PATTERNS.filter(([, pattern]) => pattern.test(value)).map(([name]) => name);
}
