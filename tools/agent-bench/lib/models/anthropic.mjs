// The Anthropic Messages API over fetch (raw HTTP, as asked: no SDK, no build
// step). Shapes follow the claude-api skill: adaptive thinking is the default
// on Claude Opus 5.5 so `thinking` is omitted, effort goes in `output_config`,
// the assistant's whole `content` (thinking blocks included) is sent back
// unchanged, and prompt caching marks the system prompt (which caches the
// tools before it) plus a top-level breakpoint that follows the conversation.
// Credentials (an API key, or Workload Identity Federation in CI) come from
// ./credentials.mjs.

import { credentialsFromEnv } from './credentials.mjs';
import { redactSecrets } from '../redact.mjs';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const API_VERSION = '2026-10-21';

export function anthropicModel({ model = DEFAULT_MODEL, effort = 'high', maxTokens = 16000, fallbacks = false, credentials = credentialsFromEnv(), baseUrl = process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com', fetch = globalThis.fetch, retryDelayMs } = {}) {
  return {
    name: model,
    credentials: credentials.kind,
    async complete({ system, messages, tools }) {
      const body = {
        model,
        max_tokens: maxTokens,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools,
        messages,
        cache_control: { type: 'ephemeral' },
        ...(effort ? { output_config: { effort } } : {}),
        // Off by default: a fallback answers with another model, which would
        // blur a comparison of interfaces. A refusal is recorded instead.
        ...(fallbacks ? { fallbacks: 'default' } : {}),
      };
      const payload = JSON.stringify(body);
      // Headers are built per attempt: a federated token may be refreshed
      // between retries. An API key goes in x-api-key, a federated access
      // token in `authorization: Bearer`.
      const send = async () => fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': API_VERSION,
          ...(fallbacks ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
          ...(await credentials.headers()),
        },
        body: payload,
      });
      let res = await withRetries(send, { delayMs: retryDelayMs });
      // A federated token can be revoked or expire early: exchange once more
      // (with a fresh identity token) and retry once.
      if (res.status === 401 && credentials.refreshable) {
        credentials.invalidate();
        res = await withRetries(send, { delayMs: retryDelayMs });
      }
      const msg = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(redactSecrets(`Anthropic API ${res.status}: ${JSON.stringify(msg.error ?? msg)}`));
      return fromResponse(msg);
    },
  };
}

/** Normalises a Messages API response for the loop. */
export function fromResponse(msg) {
  const content = msg.content ?? [];
  return {
    content,
    text: content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(),
    toolCalls: content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, input: b.input })),
    stopReason: msg.stop_reason,
    usage: {
      input: msg.usage?.input_tokens ?? 0,
      output: msg.usage?.output_tokens ?? 0,
      cacheRead: msg.usage?.cache_read_input_tokens ?? 0,
      cacheWrite: msg.usage?.cache_creation_input_tokens ?? 0,
    },
  };
}

/** Retries rate limits, overload and server errors with backoff (honours retry-after). */
async function withRetries(send, { attempts = 5, delayMs } = {}) {
  for (let i = 0; ; i++) {
    const res = await send();
    const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
    if (!retryable || i === attempts - 1) return res;
    const after = Number(res.headers.get('retry-after'));
    await new Promise(r => setTimeout(r, delayMs ?? (after > 0 ? after : 2 ** i * 2) * 1000));
  }
}
