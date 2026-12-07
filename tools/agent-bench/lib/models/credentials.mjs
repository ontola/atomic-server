// Credentials for the Anthropic API: an API key, or Workload Identity
// Federation (WIF), which swaps a short-lived OIDC token from the CI provider
// for a short-lived Anthropic access token. No dependencies, plain fetch.
//
// Precedence follows the SDKs: ANTHROPIC_API_KEY, then ANTHROPIC_AUTH_TOKEN,
// then the federation variables. Docs:
// https://platform.claude.com/docs/en/manage-claude/workload-identity-federation
// https://platform.claude.com/docs/en/manage-claude/wif-reference
//
// Rules this file keeps:
// - Every exchange presents a FRESH identity token. GitHub's tokens carry a
//   `jti` and are single-use; re-presenting one fails as `jti_reused`. So a
//   retry fetches a new one too.
// - The access token lives in this closure only. It is never logged, written
//   or put in an error message, and neither is the identity token.
// - Refresh when fewer than 120 s remain (the SDKs' advisory refresh). If that
//   refresh fails, keep the cached token until 30 s remain (mandatory).

import { readFile } from 'node:fs/promises';
import { redactSecrets } from '../redact.mjs';

export const AUDIENCE = 'https://api.anthropic.com';
export const AUTH_HISTORY_URL = 'https://platform.claude.com/keys/workload-identity?tab=history';
export const ADVISORY_REFRESH_S = 120;
export const MANDATORY_REFRESH_S = 30;
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const EXCHANGE_ATTEMPTS = 3;

// An empty variable counts as unset: a workflow `vars.X` that does not exist
// expands to an empty string.
const val = (env, k) => (env[k] && env[k].trim() ? env[k].trim() : undefined);

/**
 * Picks a credential from the environment. Returns a provider:
 *   { kind, headers(): Promise<object>, refreshable, invalidate() }
 * Throws a clear error when nothing usable is set.
 */
export function credentialsFromEnv(env = process.env, deps = {}) {
  const apiKey = val(env, 'ANTHROPIC_API_KEY');
  if (apiKey) return staticProvider('api-key', { 'x-api-key': apiKey });
  const authToken = val(env, 'ANTHROPIC_AUTH_TOKEN');
  if (authToken) return staticProvider('auth-token', { authorization: `Bearer ${authToken}` });

  const ruleId = val(env, 'ANTHROPIC_FEDERATION_RULE_ID');
  if (!ruleId) {
    throw new Error(
      'No Anthropic credentials. Set ANTHROPIC_API_KEY, or set up Workload Identity Federation: ' +
        'ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID (plus ANTHROPIC_WORKSPACE_ID when the rule covers more than one workspace), ' +
        'with an identity token from GitHub Actions (a job with `id-token: write`) or ANTHROPIC_IDENTITY_TOKEN_FILE. See tools/agent-bench/README.md.',
    );
  }
  const organizationId = val(env, 'ANTHROPIC_ORGANIZATION_ID');
  if (!organizationId) throw new Error('ANTHROPIC_FEDERATION_RULE_ID is set but ANTHROPIC_ORGANIZATION_ID is not.');

  return federationProvider({
    ruleId,
    organizationId,
    serviceAccountId: val(env, 'ANTHROPIC_SERVICE_ACCOUNT_ID'),
    workspaceId: val(env, 'ANTHROPIC_WORKSPACE_ID'),
    baseUrl: val(env, 'ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com',
    identityToken: identityTokenSource(env, deps),
    ...deps,
  });
}

function staticProvider(kind, headers) {
  return { kind, refreshable: false, headers: async () => ({ ...headers }), invalidate() {} };
}

/**
 * Where identity tokens come from, as a function that returns a NEW token on
 * every call: GitHub's token endpoint when the job has `id-token: write`,
 * else the file in ANTHROPIC_IDENTITY_TOKEN_FILE, reread on every call (a
 * projected token rotates on disk; keeping it fresh is the platform's job).
 */
export function identityTokenSource(env, { fetch = globalThis.fetch, readTextFile = p => readFile(p, 'utf8') } = {}) {
  const ghUrl = val(env, 'ACTIONS_ID_TOKEN_REQUEST_URL');
  const ghToken = val(env, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN');
  if (ghUrl && ghToken) {
    const source = async () => {
      const url = new URL(ghUrl);
      url.searchParams.set('audience', AUDIENCE);
      let res;
      try {
        res = await fetch(url, { headers: { authorization: `Bearer ${ghToken}`, accept: 'application/json' } });
      } catch (e) {
        throw new Error(`Could not reach the GitHub Actions identity token endpoint (${e.cause?.code ?? e.message}).`);
      }
      // The body is not echoed: on success it is the token itself.
      if (!res.ok) throw new Error(`The GitHub Actions identity token endpoint answered HTTP ${res.status}. Does the job have \`permissions: id-token: write\`?`);
      const body = await res.json().catch(() => ({}));
      if (typeof body.value !== 'string' || !body.value) throw new Error('The GitHub Actions identity token endpoint returned no token.');
      return body.value;
    };
    source.label = 'GitHub Actions OIDC';
    return source;
  }
  const file = val(env, 'ANTHROPIC_IDENTITY_TOKEN_FILE');
  if (file) {
    const source = async () => {
      const token = (await readTextFile(file).catch(e => {
        throw new Error(`Could not read ANTHROPIC_IDENTITY_TOKEN_FILE (${e.code ?? e.message}).`);
      })).trim();
      if (!token) throw new Error('ANTHROPIC_IDENTITY_TOKEN_FILE is empty.');
      return token;
    };
    source.label = 'ANTHROPIC_IDENTITY_TOKEN_FILE';
    return source;
  }
  throw new Error(
    'ANTHROPIC_FEDERATION_RULE_ID is set but there is no identity token: run in a GitHub Actions job with `permissions: id-token: write`, or set ANTHROPIC_IDENTITY_TOKEN_FILE.',
  );
}

/**
 * Exchanges identity tokens for Anthropic access tokens and caches the result
 * in memory. `now` (ms) and `fetch` are injectable for tests.
 */
export function federationProvider({
  ruleId, organizationId, serviceAccountId, workspaceId, baseUrl = 'https://api.anthropic.com',
  identityToken, fetch = globalThis.fetch, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)),
  log = s => process.stderr.write(`${s}\n`),
}) {
  let cached = null; // { token, expiresAt (ms) }
  let inflight = null;

  async function exchangeOnce() {
    // Fresh for this attempt; never reused, never logged.
    const assertion = await identityToken();
    const body = {
      grant_type: GRANT_TYPE,
      assertion,
      federation_rule_id: ruleId,
      organization_id: organizationId,
      ...(serviceAccountId ? { service_account_id: serviceAccountId } : {}),
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    };
    let res;
    try {
      res = await fetch(`${baseUrl}/v1/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      return { retry: true, error: new Error(`Anthropic token exchange failed: ${e.cause?.code ?? e.message}`) };
    }
    const json = await res.json().catch(() => ({}));
    if (res.ok && typeof json.access_token === 'string' && json.access_token) {
      const lifetime = Number(json.expires_in) > 0 ? Number(json.expires_in) : 60;
      return { token: json.access_token, expiresAt: now() + lifetime * 1000, lifetime };
    }
    return { retry: res.status === 429 || res.status >= 500, error: exchangeError(res, json) };
  }

  async function exchange() {
    let last;
    for (let attempt = 1; attempt <= EXCHANGE_ATTEMPTS; attempt++) {
      const r = await exchangeOnce();
      if (r.token) {
        log(`federation: exchanged a ${identityToken.label ?? 'identity'} token; access token valid for ${r.lifetime} s`);
        return r;
      }
      last = r.error;
      if (!r.retry) break;
      if (attempt < EXCHANGE_ATTEMPTS) await sleep(1000 * 2 ** attempt);
    }
    throw last;
  }

  async function token() {
    const left = cached ? (cached.expiresAt - now()) / 1000 : -Infinity;
    if (left > ADVISORY_REFRESH_S) return cached.token;
    if (!inflight) {
      inflight = exchange().finally(() => {
        inflight = null;
      });
    }
    try {
      cached = await inflight;
      return cached.token;
    } catch (e) {
      if (cached && (cached.expiresAt - now()) / 1000 > MANDATORY_REFRESH_S) {
        log(`federation: refresh failed, using the cached token until ${MANDATORY_REFRESH_S} s before it expires: ${e.message}`);
        return cached.token;
      }
      throw e;
    }
  }

  return {
    kind: 'federation',
    refreshable: true,
    headers: async () => ({ authorization: `Bearer ${await token()}` }),
    /** After a 401: the next headers() call exchanges a fresh identity token. */
    invalidate() {
      cached = null;
    },
  };
}

function exchangeError(res, json) {
  const err = json?.error ?? {};
  const requestId = json?.request_id ?? res.headers?.get?.('request-id');
  const detail = redactSecrets(`${err.type ?? 'error'}: ${err.message ?? 'no message'}`);
  let hint = '';
  if (res.status === 401) {
    hint =
      ' The likely cause: the federation rule does not match this run\'s claims (repository, ref, event, audience), or the rule id is wrong or archived.' +
      ` The Console's authentication history (${AUTH_HISTORY_URL}) shows the deny reason for this attempt` +
      ' (for example match_subject_prefix, workspace_id_required or jti_reused).';
  } else if (res.status === 400) {
    hint = ' Check the fdrl_, wrkspc_ and organization ids.';
  } else if (res.status === 403) {
    hint = ' The minted token\'s scope does not allow this.';
  }
  return new Error(`Anthropic token exchange failed: HTTP ${res.status} ${detail}${requestId ? ` (request id ${requestId})` : ''}.${hint}`);
}
