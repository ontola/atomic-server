// Masks credentials in text the harness records or shows the model: Anthropic
// keys and access tokens (`sk-ant-...`) and JWTs (OIDC identity tokens). A JWT
// is matched by its shape, two base64url JSON parts (`eyJ...`) and a
// signature, not by `eyJ` alone: random base64 in a transcript (signatures,
// Loro updates) contains `eyJ` by chance.
//
// The workflow greps the result files for the same patterns before it
// uploads them; keep the two in step (.github/workflows/agent-bench.yml).

export const ANTHROPIC_TOKEN = /sk-ant-[A-Za-z0-9_-]+/g;
export const JWT = /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;

export function redactSecrets(text) {
  if (typeof text !== 'string') return text;
  return text.replace(ANTHROPIC_TOKEN, 'sk-ant-[redacted]').replace(JWT, '[redacted JWT]');
}
