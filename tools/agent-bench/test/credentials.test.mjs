// Credentials, redaction, the token budget and the sandbox's docker argv.
// No server, no network, no Docker: fetch and the clock are injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { credentialsFromEnv, federationProvider, identityTokenSource, AUTH_HISTORY_URL } from '../lib/models/credentials.mjs';
import { anthropicModel } from '../lib/models/anthropic.mjs';
import { redactSecrets } from '../lib/redact.mjs';
import { agentLoop } from '../lib/loop.mjs';
import { scriptedModel } from '../lib/models/scripted.mjs';
import { dockerRunArgs, dockerExecArgs, sandboxConfig, CONTAINER_CLI } from '../lib/variants/sandbox.mjs';

// Token-shaped test values are put together at run time, so no literal in
// this file looks like a credential to a secret scanner.
const OAT = ['sk', 'ant', 'oat01'].join('-') + '-';
const API = ['sk', 'ant', 'api03'].join('-') + '-';

const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A JWT-shaped identity token with a unique jti, like GitHub's. */
const fakeJwt = n => `${b64url({ alg: 'RS256', kid: 'k' })}.${b64url({ sub: 'repo:ontola/atomic-server:ref:refs/heads/develop', jti: `jti-${n}`, aud: 'https://api.anthropic.com' })}.c2lnbmF0dXJl${n}`;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const GH_ENV = {
  ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  ANTHROPIC_ORGANIZATION_ID: '00000000-0000-0000-0000-000000000000',
  ANTHROPIC_SERVICE_ACCOUNT_ID: 'svac_test',
  ANTHROPIC_WORKSPACE_ID: 'wrkspc_test',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/request?api-version=2.0',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-request-token',
};

/**
 * A fake GitHub token endpoint plus Anthropic token endpoint plus Messages API.
 * `exchange(body, n)` and `messages(req, n)` decide the answers.
 */
function fakeWorld({ lifetime = 600, exchange, messages } = {}) {
  const w = { jwtsIssued: [], assertions: [], exchanges: 0, messageCalls: [], logs: [], clock: 1_000_000 };
  w.now = () => w.clock;
  w.log = s => w.logs.push(s);
  w.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === 'token.actions.example') {
      assert.equal(init.headers.authorization, 'Bearer gh-request-token');
      assert.equal(u.searchParams.get('audience'), 'https://api.anthropic.com');
      assert.equal(u.searchParams.get('api-version'), '2.0');
      const jwt = fakeJwt(w.jwtsIssued.length + 1);
      w.jwtsIssued.push(jwt);
      return json(200, { count: 1, value: jwt });
    }
    if (u.pathname === '/v1/oauth/token') {
      const body = JSON.parse(init.body);
      w.assertions.push(body.assertion);
      w.exchanges++;
      if (exchange) return exchange(body, w.exchanges);
      return json(200, { access_token: `${OAT}token${w.exchanges}`, token_type: 'Bearer', expires_in: lifetime, scope: 'workspace:developer' });
    }
    if (u.pathname === '/v1/messages') {
      w.messageCalls.push(init.headers);
      if (messages) return messages(init, w.messageCalls.length);
      return json(200, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  w.provider = (env = GH_ENV) => credentialsFromEnv(env, { fetch: w.fetch, now: w.now, log: w.log, sleep: async () => {} });
  return w;
}

test('no key and no federation: a clear error before anything runs', () => {
  assert.throws(() => credentialsFromEnv({}), /No Anthropic credentials\. Set ANTHROPIC_API_KEY, or set up Workload Identity Federation/);
  assert.throws(() => credentialsFromEnv({ ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_x' }), /ANTHROPIC_ORGANIZATION_ID is not/);
  assert.throws(() => credentialsFromEnv({ ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_x', ANTHROPIC_ORGANIZATION_ID: 'o' }), /no identity token/);
});

test('ANTHROPIC_API_KEY wins over federation; an empty one does not count', async () => {
  const key = credentialsFromEnv({ ...GH_ENV, ANTHROPIC_API_KEY: `${API}k` });
  assert.equal(key.kind, 'api-key');
  assert.deepEqual(await key.headers(), { 'x-api-key': `${API}k` });
  const w = fakeWorld();
  const fed = w.provider({ ...GH_ENV, ANTHROPIC_API_KEY: '' });
  assert.equal(fed.kind, 'federation');
});

test('federation: the exchange request has the documented fields, the token goes in a Bearer header', async () => {
  const bodies = [];
  const w = fakeWorld({ exchange: body => (bodies.push(body), json(200, { access_token: `${OAT}abc`, expires_in: 600 })) });
  const p = w.provider();
  assert.deepEqual(await p.headers(), { authorization: `Bearer ${OAT}abc` });
  assert.deepEqual(bodies[0], {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: w.jwtsIssued[0],
    federation_rule_id: 'fdrl_test',
    organization_id: '00000000-0000-0000-0000-000000000000',
    service_account_id: 'svac_test',
    workspace_id: 'wrkspc_test',
  });
  // Optional ids are left out when not set.
  const w2 = fakeWorld({ exchange: body => (bodies.push(body), json(200, { access_token: `${OAT}x`, expires_in: 600 })) });
  const { ANTHROPIC_SERVICE_ACCOUNT_ID, ANTHROPIC_WORKSPACE_ID, ...minimal } = GH_ENV;
  await w2.provider(minimal).headers();
  assert.equal('service_account_id' in bodies[1], false);
  assert.equal('workspace_id' in bodies[1], false);
});

test('federation: the token is cached, refreshed when fewer than 120 s remain, with a fresh JWT every exchange, for a run far longer than the token', async () => {
  const w = fakeWorld({ lifetime: 600 });
  const p = w.provider();
  assert.equal((await p.headers()).authorization, `Bearer ${OAT}token1`);
  w.clock += 400_000; // 200 s left: still cached
  assert.equal((await p.headers()).authorization, `Bearer ${OAT}token1`);
  assert.equal(w.exchanges, 1);
  w.clock += 81_000; // 119 s left: refresh
  assert.equal((await p.headers()).authorization, `Bearer ${OAT}token2`);
  assert.equal(w.exchanges, 2);

  // Three hours of calls every 10 s.
  for (let t = 0; t < 3 * 3600; t += 10) {
    w.clock += 10_000;
    await p.headers();
  }
  // About one exchange per 480 s (600 s lifetime, refreshed at 120 s left).
  assert.ok(w.exchanges >= 22 && w.exchanges <= 25, `${w.exchanges} exchanges`);
  // Every exchange presented a JWT fetched for it; none was presented twice.
  assert.equal(w.jwtsIssued.length, w.exchanges);
  assert.equal(new Set(w.assertions).size, w.assertions.length);
  assert.deepEqual(w.assertions, w.jwtsIssued);
});

test('federation: a refresh that fails keeps the cached token until 30 s remain, then errors', async () => {
  let down = false;
  const w = fakeWorld({ lifetime: 600, exchange: (body, n) => (down ? json(503, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }) : json(200, { access_token: `${OAT}t${n}`, expires_in: 600 })) });
  const p = w.provider();
  await p.headers();
  down = true;
  w.clock += 500_000; // 100 s left: advisory refresh fails, cached token served
  assert.equal((await p.headers()).authorization, `Bearer ${OAT}t1`);
  w.clock += 75_000; // 25 s left: mandatory
  await assert.rejects(p.headers(), /HTTP 503/);
  // Each retry of the exchange fetched its own JWT.
  assert.equal(new Set(w.assertions).size, w.assertions.length);
  assert.ok(w.assertions.length >= 4);
});

test('federation: a denied exchange names the authentication history and the likely cause, never the JWT or a token', async () => {
  const w = fakeWorld({ exchange: () => json(401, { type: 'error', error: { type: 'authentication_error', message: 'Authentication failed' }, request_id: 'req_123' }) });
  const p = w.provider();
  const err = await p.headers().then(() => null, e => e);
  assert.ok(err);
  assert.match(err.message, /HTTP 401 authentication_error: Authentication failed \(request id req_123\)/);
  assert.ok(err.message.includes(AUTH_HISTORY_URL));
  assert.match(err.message, /rule does not match this run's claims/);
  assert.equal(w.exchanges, 1, 'a 401 is not retried');
  for (const secret of [...w.jwtsIssued, 'gh-request-token']) {
    assert.ok(!err.message.includes(secret));
    assert.ok(!err.stack.includes(secret));
  }
  assert.doesNotMatch(err.message, /eyJ/);
});

test('federation: nothing logged contains a JWT, the request token or an access token', async () => {
  const w = fakeWorld({ lifetime: 300 });
  const p = w.provider();
  for (let i = 0; i < 10; i++) {
    await p.headers();
    w.clock += 200_000;
  }
  assert.ok(w.logs.length >= 5);
  const all = w.logs.join('\n');
  assert.doesNotMatch(all, /eyJ|sk-ant-|gh-request-token/);
  assert.match(all, /access token valid for 300 s/);
});

test('an identity token file is reread for every exchange', async () => {
  let n = 0;
  const source = identityTokenSource({ ANTHROPIC_IDENTITY_TOKEN_FILE: '/x' }, { readTextFile: async () => `${fakeJwt(++n)}\n` });
  assert.equal(await source(), fakeJwt(1));
  assert.equal(await source(), fakeJwt(2));
  const missing = identityTokenSource({ ANTHROPIC_IDENTITY_TOKEN_FILE: '/nope' }, { readTextFile: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
  await assert.rejects(missing(), /Could not read ANTHROPIC_IDENTITY_TOKEN_FILE \(ENOENT\)/);
});

test('GitHub token endpoint errors do not echo the response', async () => {
  const source = identityTokenSource(GH_ENV, { fetch: async () => new Response('{"value":"eyJleaked.eyJleaked.x"}', { status: 403 }) });
  const err = await source().then(() => null, e => e);
  assert.match(err.message, /HTTP 403\. Does the job have `permissions: id-token: write`\?/);
  assert.doesNotMatch(err.message, /leaked/);
});

test('Messages API: federated calls send Bearer (not x-api-key); a 401 refreshes once and retries once', async () => {
  const w = fakeWorld({
    messages: (init, n) => (n === 2 ? json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid token' } }) : json(200, { content: [{ type: 'text', text: `ok ${n}` }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })),
  });
  const model = anthropicModel({ credentials: w.provider(), fetch: w.fetch, baseUrl: 'https://api.anthropic.com' });
  assert.equal((await model.complete({ system: 's', messages: [], tools: [] })).text, 'ok 1');
  assert.equal((await model.complete({ system: 's', messages: [], tools: [] })).text, 'ok 3');
  assert.equal(w.exchanges, 2, 'the 401 forced one new exchange');
  assert.deepEqual(w.messageCalls.map(h => h.authorization), [`Bearer ${OAT}token1`, `Bearer ${OAT}token1`, `Bearer ${OAT}token2`]);
  assert.ok(w.messageCalls.every(h => !('x-api-key' in h) && h['anthropic-version']));

  // A second 401 in a row is an error, without the token in it.
  const w2 = fakeWorld({ messages: () => json(401, { type: 'error', error: { type: 'authentication_error', message: 'nope' } }) });
  const model2 = anthropicModel({ credentials: w2.provider(), fetch: w2.fetch, baseUrl: 'https://api.anthropic.com' });
  const err = await model2.complete({ system: 's', messages: [], tools: [] }).then(() => null, e => e);
  assert.match(err.message, /Anthropic API 401/);
  assert.doesNotMatch(err.message, /sk-ant-oat01/);
  assert.equal(w2.messageCalls.length, 2);
  assert.equal(w2.exchanges, 2);
});

test('Messages API with an API key: x-api-key, a 401 is not retried', async () => {
  const calls = [];
  const fetch = async (url, init) => (calls.push(init.headers), json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
  const model = anthropicModel({ credentials: credentialsFromEnv({ ANTHROPIC_API_KEY: `${API}secret` }), fetch });
  await assert.rejects(model.complete({ system: 's', messages: [], tools: [] }), /Anthropic API 401/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]['x-api-key'], `${API}secret`);
  assert.equal(calls[0].authorization, undefined);
});

test('redactSecrets masks Anthropic tokens and JWTs, and leaves random base64 alone', () => {
  const jwt = fakeJwt(7);
  const text = `key ${API}AbC_d-1 and token ${OAT}xyz; jwt ${jwt} end; sig "abceyJ0+/Zz=="`;
  const r = redactSecrets(text);
  assert.doesNotMatch(r, /sk-ant-[A-Za-z0-9_-]/);
  assert.ok(!r.includes(jwt));
  assert.match(r, /\[redacted JWT\] end/);
  assert.match(r, /abceyJ0\+\/Zz==/);
});

test('the loop redacts tool output and stops when the token budget is used up', async () => {
  const session = { system: 's', tools: [], execute: async () => ({ output: `found ${fakeJwt(1)} and ${OAT}leak`, isError: false }) };
  const model = scriptedModel(Array.from({ length: 10 }, () => ({ calls: [{ name: 't', input: {} }] })));
  // The scripted model reports 110 tokens a turn.
  const r = await agentLoop({ model, session, prompt: 'go', tokenBudget: 300 });
  assert.equal(r.stopReason, 'token_budget');
  assert.equal(r.turns, 3);
  const results = r.messages.filter(m => m.role === 'user' && Array.isArray(m.content)).flatMap(m => m.content.map(b => b.content));
  assert.equal(results.length, 2);
  for (const out of results) {
    assert.doesNotMatch(out, /eyJ|sk-ant-oat01-leak/);
    assert.match(out, /\[redacted JWT\] and sk-ant-\[redacted\]/);
  }
});

test('sandbox: docker run is locked down, never root, no docker socket, the CLI read-only', () => {
  const args = dockerRunArgs({ name: 'agent-bench-x', image: 'agent-bench-sandbox', network: 'agent-bench', user: '1001:118', work: '/tmp/r/work', home: '/tmp/r/home', cli: '/repo/target/release/atomic-cli' });
  const pairs = new Map();
  for (let i = 0; i < args.length - 1; i++) if (args[i].startsWith('--')) pairs.set(`${args[i]} ${args[i + 1]}`, true);
  for (const p of ['--network agent-bench', '--user 1001:118', '--cap-drop ALL', '--security-opt no-new-privileges', '--pids-limit 256', '--memory 1g', '--memory-swap 1g', '--ipc none']) {
    assert.ok(pairs.has(p), `missing ${p}`);
  }
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--init'));
  assert.ok(args.includes(`type=bind,source=/repo/target/release/atomic-cli,target=${CONTAINER_CLI},readonly`));
  assert.ok(args.includes('type=bind,source=/tmp/r/work,target=/work'));
  assert.ok(args.includes('type=bind,source=/tmp/r/home,target=/home/bench'));
  assert.ok(!args.some(a => /docker\.sock|--privileged|--network=?host|--cap-add/.test(a)));
  // No harness environment goes in: only these four.
  const envs = args.flatMap((a, i) => (a === '--env' ? [args[i + 1].split('=')[0]] : []));
  assert.deepEqual(envs, ['HOME', 'PATH', 'LANG', 'TERM']);
  assert.deepEqual(args.slice(-3), ['agent-bench-sandbox', 'sleep', 'infinity']);

  assert.deepEqual(dockerExecArgs('agent-bench-x', 'ls -la', 30_000), ['exec', '--workdir', '/work', 'agent-bench-x', 'timeout', '--kill-after', '2', '30', 'bash', '-c', 'ls -la']);
  assert.notEqual(sandboxConfig({}).user.split(':')[0], '0');
});
