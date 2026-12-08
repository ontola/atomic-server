// Talking to an atomic-server from Node: an owner identity that signs commits
// (through @tomic/lib, loaded from the repo's built browser/lib/dist), signed
// HTTP requests, OAuth tokens for the hosted MCP endpoint, and a tiny MCP client.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '../../..');

/** The release atomic-cli if it is built, else the debug one (about 2.5 s a call, which would distort the latency metric). */
export function defaultCli() {
  const release = path.join(REPO, 'target/release/atomic-cli');
  return existsSync(release) ? release : path.join(REPO, 'target/debug/atomic-cli');
}
const LIB_DIST = path.join(REPO, 'browser/lib/dist/index.js');

// Node's fetch reuses keep-alive sockets; when the server has just closed one,
// a request fails before it is sent ("fetch failed", socket closed/reset).
// Retry those twice. Covers @tomic/lib too, which uses the global fetch.
const rawFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rawFetch(input, init);
    } catch (e) {
      const code = e.cause?.code ?? '';
      const transient = e.name === 'TypeError' && /ECONNRESET|UND_ERR_SOCKET|EPIPE|ECONNREFUSED|UND_ERR_CLOSED/.test(code);
      if (!transient || attempt >= 2) throw e;
      if (process.env.ATOMIC_BENCH_DEBUG) process.stderr.write(`retrying after ${code}\n`);
      await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
    }
  }
};

let libPromise;

/** @tomic/lib, with its console chatter muted unless ATOMIC_BENCH_DEBUG is set. */
export function tomic() {
  if (!libPromise) {
    if (!process.env.ATOMIC_BENCH_DEBUG) {
      for (const k of ['log', 'info', 'debug', 'warn']) console[k] = () => {};
    }
    libPromise = import(LIB_DIST)
      .catch(e => {
        throw new Error(
          `Could not load @tomic/lib from ${LIB_DIST}. Build it first: cd browser && pnpm install && pnpm run -r build\n${e.message}`,
        );
      })
      .then(async lib => {
        await lib.enableLoro();
        return lib;
      });
  }
  return libPromise;
}

/** A fresh ed25519 identity: { subject, privateKey, secret }. */
export async function newIdentity(name) {
  const lib = await tomic();
  const keys = await lib.Agent.generateKeyPair();
  const subject = lib.agentSubject(keys.publicKey);
  return { name, subject, privateKey: keys.privateKey, publicKey: keys.publicKey, secret: lib.Agent.buildSecret(keys.privateKey, subject) };
}

/** A Store that signs as `identity`. No local database: writes go straight to the server. */
export async function storeFor(server, identity) {
  const lib = await tomic();
  const agent = new lib.Agent(new lib.JSCryptoProvider(identity.privateKey), identity.subject);
  const store = new lib.Store({ serverUrl: server, agent, connect: false });
  store.setServerConnected?.(true);
  return { store, agent, lib };
}

/** POST JSON signed as `agent` (the way the app approves an MCP client). */
export async function signedPost(server, agent, pathname, body) {
  const lib = await tomic();
  const url = new URL(pathname, server).href;
  const payload = JSON.stringify(body);
  const headers = await lib.signRequest(url, agent, {}, { method: 'POST', body: payload });
  const res = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: payload });
  const text = await res.text();
  if (!res.ok) throw new Error(`${pathname} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}

const REDIRECT = 'http://localhost/agent-bench/callback';

/**
 * An MCP access token for a new issued agent, approved by `owner`, the way the
 * consent page does it: register a client, ask for an issued agent, let
 * `grant(agentSubject)` give it rights, approve, swap the code.
 */
export async function mintMcpToken(server, owner, { clientName, write, grant }) {
  const reg = await (await fetch(new URL('/oauth/register', server), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }),
  })).json();
  if (!reg.client_id) throw new Error(`Client registration failed: ${JSON.stringify(reg)}`);

  const { agent, nonce } = await signedPost(server, owner, '/oauth/agent', { client_id: reg.client_id });
  if (grant) await grant(agent);

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { redirect_url } = await signedPost(server, owner, '/oauth/approve', {
    client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, nonce, write,
  });
  const code = new URL(redirect_url).searchParams.get('code');

  const res = await fetch(new URL('/oauth/token', server), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: reg.client_id }),
  });
  const token = await res.json();
  if (!token.access_token) throw new Error(`Token exchange failed: ${JSON.stringify(token)}`);
  return { token: token.access_token, agent };
}

/** JSON-RPC over `POST /mcp`, one request per call. */
export class McpClient {
  constructor(server, token) {
    this.url = new URL('/mcp', server).href;
    this.token = token;
    this.id = 0;
  }

  async rpc(method, params) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
    });
    if (!res.ok) throw new Error(`MCP ${method} answered ${res.status}: ${await res.text()}`);
    const msg = await res.json();
    if (msg.error) throw new Error(`MCP ${method}: ${msg.error.message}`);
    return msg.result;
  }

  async listTools() {
    return (await this.rpc('tools/list', {})).tools;
  }

  /** Raw tool result: { text, isError }. */
  async callRaw(name, args) {
    const result = await this.rpc('tools/call', { name, arguments: args });
    const text = (result.content ?? []).map(c => c.text ?? '').join('\n');
    return { text, isError: !!result.isError };
  }

  /** Tool result parsed as JSON; throws on a tool error. */
  async call(name, args) {
    const { text, isError } = await this.callRaw(name, args);
    if (isError) throw new Error(`${name}: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** Waits until the server answers 200 (never trust the port alone: redb's lock outlives it). */
export async function waitForServer(server, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if ((await fetch(server)).status === 200) return;
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`No 200 from ${server} within ${timeoutMs / 1000}s`);
}
