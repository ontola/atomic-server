# Atomic as an MCP server

> **Status:** One implementation. The node serves the tools at `POST /mcp`
> (`server/src/mcp/`): OAuth 2.1 authorization server plus Streamable HTTP
> resource server, reads and, if the person allowed editing, writes. A write is
> a commit the node signs as the *issued agent* behind the token (its key is
> derived again from the token's claims, never stored, never the person's), sent
> through the normal commit pipeline, so the ACLs the person granted that agent
> are the limit and Connected apps shows it by name and revokes it. The local
> `@tomic/mcp` (`browser/mcp`) is only a stdio bridge to that endpoint with a
> token from `atomic-mcp connect` (OAuth with a loopback redirect). The in-app
> assistant keeps its own tool list (`useAtomicTools`, `assistant-tools.ts` in
> `@tomic/lib`), which is the one place the verbs are still implemented twice;
> `atomic-cli connect` and `ad-generate connect` still use a key of their own
> (`/app/connect-agent`).
> The desktop app (Tauri) works both ways: its assistant can run the person's
> own stdio MCP servers (the list is kept in Rust and an add or edit needs a native
> confirmation showing the exact command, `desktop/src/mcp_stdio.rs`; the webview
> can only start a listed entry, never pass a command; importing from other apps
> is done in Rust too, so their env secrets never reach the page).
> **Connect an app or agent** (a dialog in AI settings and Connected apps,
> web and desktop, `components/ConnectAgents/`) gives per-client steps for
> Claude, ChatGPT, Claude Code, Codex, Cursor, Gemini CLI and other clients:
> the `/mcp` of the server that hosts the current drive (the embedded node's
> on desktop; none for a drive no server hosts), a paste-in prompt pointing at
> the public guide `docs/src/app/connect-ai-agents.md`, and a live "Check it
> works". For that the node sets `used-at` on the issued Agent resource on the
> agent's first `/mcp` call (`mcp/activity.rs`, one commit per agent); the
> dialog watches agents that join the home drive's connected-apps list while
> it is open. It records first use only, not last use. A browser on the same
> machine has no identity, so `/app/authorize-mcp` there hands the request to the
> app with the `atomic://authorize-mcp` deep link. Not done: `semantic_search` on `/mcp`, `format=compact`, refresh-token rotation, a per-process-independent one-time code
> store.
> Companion to [`actions.md`](./actions.md) (one verb list, many surfaces),
> [`json-ad-compact.md`](./json-ad-compact.md) (the wire dialect),
> [`atomic-lib-runtime.md`](./atomic-lib-runtime.md) (`AtomicNode`),
> [`plugins.md`](./plugins.md) (issued agents, unattended writes),
> [`SDK-API-design.md`](./SDK-API-design.md) (agent DX), and
> [`planning/oidc-oauth.md`](https://github.com/ontola/atomic-server/blob/cursor/oidc-oauth-reconsider-1cb5/planning/oidc-oauth.md)
> (PR #1310; not on `develop` yet).
>
> **Decision:** Ship Atomic as an MCP *server*. Reads may live on the node.
> Writes stay signed commits from a key the caller holds — locally that is
> the user's Agent; remotely that is an **issued agent**, never the user's
> root and never an OAuth Bearer on `/commit`. Do not grow a fifth tool
> list. Do not wrap the Tauri DOM bridge and call it a data API.

## Why

The in-app assistant already *consumes* MCP (`McpServersContext`, Exa as a
default). Cursor, Claude Desktop, Claude Code, and ChatGPT cannot *talk to
Atomic*. That is the missing half of
[`SDK-API-design.md`](./SDK-API-design.md): an LLM agent should read and
edit a drive the same way a human does, from any client that speaks MCP.

The tool surface already exists. `useAtomicTools.ts` is a React hook around
get / query / search / schema / create / edit, speaking compact JSON-AD.
[`actions.md`](./actions.md) already lists "MCP server (future)" as a
projection of the same registry and warns that a new server would otherwise
become a fifth enumeration. [`json-ad-compact.md`](./json-ad-compact.md)
phase 4 is explicitly "server-side `format=compact` so MCP server & other
clients share it". The product intent is not new; the endpoint is.

## What this is not

| Existing thing | Why it is not this |
| --- | --- |
| Atomic Assistant + user-added MCP servers | We are a client of other people's tools. This plan is Atomic *as* the server. |
| Desktop `tauri-plugin-mcp-bridge` (`127.0.0.1:9223`) | DOM automation for e2e. Unauthenticated loopback, page JS, not the graph. Keep it; do not extend it. |
| `/app/token` Bearer AUTH | Signed Authentication Resource. MCP HTTP clients speak OAuth 2.1, not Ed25519 AUTH. |
| OpenAI-compatible chat endpoint (#1259) | Model inference. Orthogonal. A hosted proxy still must not sign user commits. |

## The write problem

Atomic writes are Ed25519 commits with a Loro update. The private key is
the identity (`did:ad:agent:{pubkey}`). MCP HTTP clients (Cursor, etc.)
are generic JSON-RPC callers: they present a Bearer token and invoke a
tool. They will not mint a Loro delta or sign a commit.

So a *remote* MCP handler that "just writes" has only two honest options,
and one of them is forbidden:

1. **The node signs as the user.** Forbidden. [#1310](https://github.com/ontola/atomic-server/pull/1310)
   D1: `POST /commit`, resource AUTH, WS `AUTH`, and Iroh `AUTH` never
   accept an OIDC/OAuth token. "The node signing content commits as the
   user" is on that PR's forbidden list. A Bearer on `/mcp` must not
   become a commit whose `signer` is the human's root DID.
2. **A different Agent signs, and the node may hold that key.** This is
   already how unattended plugins work (`plugins.md` B4): an app is issued
   its own Agent, the key lives on the node wrapped by the node key, writes
   are attributable to that DID, revoking is taking it off `write`. MCP is
   the same shape with a different caller.

A *local* MCP process sits next to a key the user already has. It signs
the way the data-browser does (`resource.save()` → `exportLoroDelta` →
commit). That is the "writes happen client-side" path, and it needs no
new identity primitive.

Two deployments, one tool list:

```text
Local (stdio / loopback HTTP)
  key = the user's Agent (env, desktop keychain, OPFS)
  signs commits itself
  MCP spec: stdio does not do OAuth

Remote (Streamable HTTP on the node)
  OAuth 2.1 resource server  (MCP spec 2025-06-18+)
  reads  = existing check_read, as the consented Agent
  writes = issued agent the node holds, scoped at consent
           never the user's root, never Bearer-on-/commit
```

v1 is local, with writes. Remote starts **read-only**. Hosted writes wait
on issued agents landing for plugins (#1307 / the #1275 shape) so MCP does
not invent a third signing identity.

## OAuth: which PR is actually relevant

MCP's HTTP transport is OAuth 2.1 with PKCE. The MCP *server* is a
**resource server** (RFC 9728 protected-resource metadata, `401` +
`WWW-Authenticate: resource_metadata=...`). The **authorization server**
is a separate role. Stdio is exempt.

Two open/closed PRs look similar and are not:

| PR | Role | What MCP needs from it |
| --- | --- | --- |
| **#1310** OIDC/OAuth retarget | Atomic as *relying party* ("Sign in with Google") | Helps a *human* reach the data-browser with nothing to memorize. An MCP client will not complete that browser flow just to get an `atomic_session` cookie. Useful later as *an* AS if the operator's IdP is advertised as the MCP authorization server — optional, not v1. |
| **#1275** (closed) issued agents / "Sign in with Atomic" | Atomic as *authorization server* | This is the load-bearing one. Consent page, app-shaped client, issued Agent, redirect with no secret in the URL. Remote MCP is that product with a standardized token instead of a one-off query string. Reopen the AS slice when remote MCP is scheduled; do not rebuild it inside `/mcp`. |

#1310 D1 still applies verbatim: an OIDC access token is not an Atomic
principal. Token-exchange into a SessionCert or an issued Agent; then
Ed25519 as today. The MCP Bearer is proof *to the MCP handler*, not to
`/commit`.

#1310's "use my OIDC token to call the API from a script → No, by design
(D1); issued app keys, PR #1275 shape" is the same sentence as this plan.

Do not implement a bespoke MCP auth that skips RFC 9728. Cursor and Claude
will not speak it.

## Tool surface

Do not copy `TOOL_NAMES`. Extract the **headless** verbs from
`useAtomicTools.ts` so the assistant, a CLI, and MCP are one implementation.

In MCP:

- **Tools** — `get_atomic_resource`, `query`, `semantic_search`,
  `get_schema`, `get_user_classes`, `describe_table`, `describe_dashboard`,
  `create_resource`, `edit_atomic_resource`, and the table/dashboard
  builders that already go through compact. Same compact JSON-AD as the
  assistant (`toCompact` / `fromCompact`). Short `#xxxxxxxx` refs at the
  tool boundary.
- **Schema tools** (hosted, built) — `find_schema({query, limit?})` and, on
  write connections only, `ensure_ontology({drive, schema, shortname?})`,
  twins of the assistant's tools (`schemaTools.ts`). Both run on the Rust
  JSON Schema import/export (`lib/src/schema/json_schema.rs`, shared fixture
  with `@tomic/lib`). `ensure_ontology` signs every commit as the issued
  agent and sends it through the commit pipeline (`CommitSink` in
  `EnsureTarget`), so rights apply as for `create_resource`.
  `get_user_classes` stays as a deprecated alias of `find_schema` with an empty
  query; `get_schema` stays. The descriptions tell the model to search first,
  reuse classes, put constraints in the schema, and that renaming a shortname
  or changing a type makes a new property.
- **Resources** — `atomic://{subject}` (or the subject URL itself).
  `resources/read` is GET; `resources/list` is a drive/query listing.
  This mapping is almost free and is how clients that prefer resources
  over tools will find data.
- **Not MCP** — `navigate_to_resource`, `change_theme`, anything that
  needs a React `navigate` or a toast. Those stay assistant-only.

[`actions.md`](./actions.md) step 4 (AI-tool / MCP derivation) is the
simple verbs (delete, favorite, …). The data tools above are richer and
already written; extract them first, derive the simple ones from the
registry second.

Wire dialect stays compact, never stored. Phase 4 of
[`json-ad-compact.md`](./json-ad-compact.md) (`format=compact` on the
server) is what lets a *Rust* MCP handler skip reimplementing resolution.
A TypeScript local MCP can ship before that, importing the existing
module. Long-term the graph verbs belong on `AtomicNode`; UI verbs do not.

## Sequencing

1. [x] **Extract headless tools** from `useAtomicTools.ts` (and
   `jsonAdCompact.ts`) so they take a `Store`, not a hook. Assistant keeps
   working; this is the shared library MCP will call. Cheap, unblocks
   everything, and is the
   [`actions.md`](./actions.md) "fifth enumeration" fix even if MCP slips.
2. [x] **Local stdio MCP.** Node script or small binary. Its own key,
   approved in the app (the agent secret still works for scripts). Read +
   write. This is the
   Cursor/Claude Desktop config people actually add. Highest ROI; no AS.
3. [ ] **Server `format=compact`.** json-ad-compact phase 4. Needed before a
   Rust remote handler is worth writing.
4. [x] **Remote Streamable HTTP, read-only.** RFC 9728 metadata, OAuth 2.1
   against Atomic-as-AS (#1275 reopened) *or* the operator IdP if #1310
   has already advertised one. Writes return a clear "use local MCP /
   issued agent not yet" error, not a silent server-side save.
5. [ ] **Remote writes as issued agent.** Same key-on-node pattern as plugin
   unattended runs. Consent scopes: at least drive + read/write. `signer`
   is the issued DID. The user's root never touches the commit.

## Hosted endpoint (step 4, built)

`server/src/mcp/`. No state to store: client ids, authorization codes and
tokens are signed with a key derived from the node key for this purpose
(`Db::derive_node_key`), so nothing here can open a stored secret.

```text
POST /mcp                  401 + WWW-Authenticate: resource_metadata=…
GET  /.well-known/oauth-protected-resource      (RFC 9728) names this node
GET  /.well-known/oauth-authorization-server    (RFC 8414)
POST /oauth/register       dynamic client registration; client_id = signed registration
GET  /oauth/authorize      validates client + redirect_uri, redirects to <app>/app/authorize-mcp
POST /oauth/agent          (signed by the person) a fresh issued agent for this client
     …the app grants that agent `read` on the drives picked, as the person…
POST /oauth/approve        (signed by the person) returns the redirect_url carrying the code
POST /oauth/token          code + PKCE verifier -> access (1 h) + refresh (90 d) tokens
```

- **The issued agent** is an Ed25519 identity derived from the node key, the
  approving person, the client and a nonce. Reads need no private key, so
  nobody holds it; the node can re-derive it if hosted writes (step 5) come,
  without storing a key. The node names its Agent resource after the client,
  so Connected apps shows a name rather than a key.
- **Rights are the ACLs**, as for the local MCP. A token is only "who am I":
  what it can read is what the agent is listed on. Revoking (Connected apps)
  removes the agent from the drives; the token keeps working and sees nothing.
- **Nothing signs as the person.** `/oauth/agent` and `/oauth/approve` are
  ordinary signed requests (version 2, method and body covered). A bearer
  token is accepted on `/mcp` only, never on `/commit` or the WebSocket.
- **Redirects** are exact-match against the registered URIs (https, http on
  localhost, or an app scheme), and an unregistered one is answered, never
  redirected to.
- Known limits: codes are single-use per process (a restart forgets spent
  codes, which are valid for two minutes and PKCE-bound); refresh tokens are
  not rotated server-side. The typed tools take short refs
  (`atomic:` and the start of a subject, see `agent-shell.md`) but answer with
  whole subjects.

### Honest rights

Rights in the data are not enough to write: a node can hold a leftover copy of
a drive its `SyncPolicy` does not admit, and then refuses every commit.
`list_drives` therefore says `canEdit: false` for it, with `lastChange` and a
note (the copy may be out of date, turning on hosting fixes it), and every
write tool answers with the same words (`write::not_hosted`). A folder shared
by itself goes by its drive. The check is `drive_is_allowed`, which only
looks; `admit_decision` would start a grace window. So a drive that is still
in that window is reported as not hosted too. `not_enrolled_message` is what
browser clients match on and stays as it is.

## Apps: build, check and debug (built)

The verb `app` of the `sh` tool (`server/src/mcp/app.rs`): `create`, `update`,
`check`, `try`, `source`, `errors`, `open`, and `--help` as the author's guide.

**One source for what the browser also has.** `build.rs` copies six files of
the browser into the server (`SHARED_FILES`): the terms of plugins and apps
(`plugin-schema-terms.json`, which `pluginSchema()` returns), the author's
guide (`appGuide.md`, also in the assistant's `create_app`), the client apps
get as `store` (`viewClient.js`), what a check answers (`checkAnswers.js`), and
for a try the hands (`checkDriver.js`) and the steps (`appTrySteps.js`).
What `createApp` makes is held to one list, `lib/tests/fixtures/app-create.json`:
the vitest of `plugin-app.ts` writes it, a server test compares `app create`
with it resource by resource.

**Being built.** An app says that it is not ready with `building-since`: when it
was last worked on. `app create` always sets it, `app update` with a source
renews it, and a check that is not `broken` takes it away. A person who opens
the app meanwhile sees a loading screen, and after ten minutes without a
renewal that building seems to have stopped. An app that was finished once
never gets it again, so an update does not close it. The assistant in the app
does the same (`setAppBuilding`), and writes 0 when its reply ends too early.
So the first step is `app create` without a source.

Not built: a table made with `create --class table --parent APP` is not in
`(await store.getData()).tables`, as it is for the assistant (`addAppTable`).
The source names it by its subject.

**The check** (`app_check.rs`, `plugin-runtime/src/check.js`) opens the module
in the embedded QuickJS with a small DOM and the real `viewClient.js`, answered
by a store without data: no network, no secrets, no capabilities, 5 seconds,
and the runtime's fuel and memory limits. That store (`checkHost` in
`checkAnswers.js`) knows how the app's own tables are defined (`known_of` in
`app.rs`, `readCheckedApp.ts` in the browser) and keeps what the app writes in
memory. The browser's check also presses the buttons; here that is left to
`app try`. An error counts as `broken` only when
nothing the stand-in lacks was touched before it. A name or a property that
browsers have and the stand-in does not (`browser-names.txt`, generated from
Chromium), a layout measure, or an answer the store made up turns the verdict
into `could not tell`. Without the plugin runtime the verdict is always
`could not tell` and says why.

**Using it** (`app try`, `try_steps` in `app_check.rs`, `plugin-runtime/src/try.js`)
takes the steps of the assistant's `try_app` and gives the same report. It runs
in the same place as the check, with the same limits, and needs the same rights.
`appTrySteps.js` walks the steps and writes the report for both, `checkDriver.js` finds,
presses and types. In the runtime each opening of the app is a JavaScript
context of its own, and the made-up store lives next to them, so `reopen` loses
what was not saved. A wait moves the page's own clock and takes no time.

- A step that needs a real browser (a canvas, a drag with the pointer, a place
  on the screen), and an error or a missing text after the app used something
  the stand-in lacks, is `unknown`, with the reason. `failed` is only for what
  is certain.
- The form of the host (`store.ui.form`, and so `store.ui.list`) is drawn in the
  page by `checkForm.js`, as in the browser's try. While the app only opens it
  is filled in with an example.
- A try that went well says in `notSeen` what the app was not seen doing with
  its rows. Of that one try: a connection keeps nothing between scripts, where
  the assistant's `lastPass.ts` counts over a whole chat. The buttons of
  `store.ui.list` count as seen: told of those, a model made them again. A note
  on lists that never had two rows had no effect in nine apps, and is gone.
- The report is for the author of the app: the driver lives in the page with it,
  so an app can make its own steps look good. `ok` is no judgement on somebody
  else's app.
- A handler that keeps the page busy for 0.7 seconds is stopped and reported.
  It must also have done a fixed amount of work by then, so a busy server does
  not make a good app look like an endless loop.
  All steps together get 6 seconds, or what is left of the script.
- Its time ends a try, not the runtime's fuel, so the steps taken by then are
  always reported.
- A text or button that is in the app but hidden, while a style the stand-in
  cannot read may show it (`:has`, nesting), is `unknown`.

**Errors of people who opened the app** go from the frame to the page
(`appErrorReporter.ts`: failed loads, uncaught errors, unhandled rejections and
`console.error`), and in batches to `POST /app-errors` of the server that hosts
the drive, signed. Nothing is sent for a drive without a server. The server
wants a signed-in agent who may **write** the app, and the page does not send
for anyone else: an app reads what the person who opens it may read, its frame
has no network on purpose, and a message can hold any of it. So errors that
only read-only visitors run into are not seen. The server removes addresses and
tokens from the stack, keeps no reporter, counts the same error once, and keeps 50 per app
for 30 days in a tree of its own (`Tree::AppErrors`): not commits, so they do
not sync or stay in the history. They go when the app is destroyed. Reading
takes the right to write the app, since a message can hold data of the person.
Each carries the name of the source it came from (a hash), so `app errors` says
`current` or `older`.

### The one exception to "a connection never changes who has access"

`check_keeps_sharing` refuses every commit of a connection that touches
`read`, `write` or `append`. An app needs its own agent on its own `read` and
`write`: that is how the frame's writes stay inside the app. So
`Edits::new_app` applies one commit past that check, when all of this holds:

- it is the genesis of a new resource, of class `app`, directly in the drive;
- the connection may **write** that drive (creating only needs `append`);
- `read` and `write` hold exactly one agent, and there is no `append`;
- that agent was made in the same function call, from fresh random bytes. No
  option, field or value of a script reaches this place, so nobody can name one.

`grants_only` looks at the signed commit itself for this, just before it is
applied. Later commits on the app take the ordinary path, so its rights cannot
be changed after that.

What could someone with a connection gain?

- *A second identity to act as?* No. The private key goes into the node's
  store of app agents, wrapped with the node key as with `POST /app-agent`, and
  is not returned, printed or logged. The node uses it only for that app's code.
- *More reach?* No. The agent is listed on the app alone, which lies in a
  drive the connection could already write.
- *Rights for a friend?* No. The list has one place and the new agent is in it.
- *Rights that outlive a revoke?* The app and its agent stay when the
  connection is revoked, like anything else it made. The agent then only does
  what the app's code does when a person opens it. As with every resource, the
  store lists the one who made it on its `write`, so a revoked connection keeps
  that right on what it made itself; that is how hosted writes work already,
  not something `app` adds.
- *Code that runs as a person?* An app runs in a null-origin frame, writes as
  its own agent and reads what the person who opens it may read. A connection
  could already write the source of an app before this. Asking people before
  they open an app whose code changed is separate work (#3225).
- *Unattended runs?* No. `app create` makes no schedule and grants no
  capability; those need a request signed by the person.

What stays: who may write an app may report errors on it, so the text in
`app errors` can be made up, also to talk to the agent that reads it. It is
data, not instructions, and the command says so. Reports are limited to 20 a minute per agent.

## Websites (built)

The verb `website` of the `sh` tool (`server/src/mcp/website.rs`): `create`,
`update`, `source`, `check`, `open`, and `--help` with `websiteGuide.md`, the
guide the assistant in the app has too (`SHARED_FILES`). What is stored is in
[`website-pages.md`](./website-pages.md).

- **Files** come from the script's scratch space, by name or as a directory
  (`website update SITE site`), or one from stdin with `--file`. A command of
  the host could not read those files before; `Host::run_with_files` in
  `lib/src/shell` hands them over, to read only.
- **Short refs** in the reference attributes are written out before saving, as
  `atomic:…` and as the assistant's `#…`. (`app` does not do this for sources.)
- **One commit per command.** The check runs on the files before they are
  saved, so what is saved already says whether it is finished
  (`buildingSince`). A broken website is saved, files that cannot be a website
  (a wrong path, too large) are not.
- **Only what the connection can read.** A person publishes with rights of
  their own, so a file that names something this connection cannot read
  (`data-each`, `data-resource`, `data-document`, `data-file`, also in a part
  that is not on the page now) is refused and nothing is saved. The message is
  the same whether or not it exists. What the stored files show already may
  stay, as long as it shows no more: the same options, no other fields. The app
  asks the person before publishing as well.
- **Edits meanwhile.** `update` reads the website again right before it writes,
  and changes only the files it was given in that. A given file that changed
  during the check is refused, with the message to read it again.
- **The check** (`website_check.rs`) parses with html5ever and follows the rules
  of the app's build (`cleanWebsite.ts`, `buildWebsite.ts`); a rule that changes
  there has to change here. It reads no rows, so an address in a row that is
  no address, or a table with more than 500 rows, is only noticed in the app.
  Parts of a page that a link names and that are not there are only reported here.
  The parser gets the page in parts and reads the script's clock in between:
  deeply nested elements would keep it busy for minutes. Of many messages it
  keeps the first 40 and counts the rest, and a message names 30 columns at most.
- **Never public.** Publishing takes a request signed by a person, for which
  there is no command. `create` and `update` refuse a place whose `read` or
  `write` has the public agent, also when a parent higher up does.
- **Version 1** and websites on a drive's own terms are not converted here: the
  person opens and changes them in the app once.

## Behind a gateway: one address for a provider

A hosting provider wants one MCP address for every customer (directory
listings need one stable HTTPS URL), while each drive lives on one of its
servers. `--mcp-public-origin` (`ATOMIC_MCP_PUBLIC_ORIGIN`) names the origin of
a gateway that forwards `/mcp`, `/oauth/*` and `/.well-known/oauth-*` to this
server with `X-Forwarded-Host` set to the gateway's host.

- That host counts as one of this server's names (`context::host_is_served_here`),
  so the request origin is the gateway's: issuer, resource, the `iss` on the
  code, the `server` the consent page signs `/oauth/agent` and
  `/oauth/approve` for. Nothing else changes; tokens and client ids are signed
  with the same derived key, so they work at both addresses.
- `/server` advertises `<origin>/mcp` as `mcpUrl`. The Connect dialog shows
  it for a drive this server hosts, and `/app/authorize-mcp` trusts a
  `server` equal to the advertised origin of the server the app talks to. The
  app never hardcodes a provider's address.
- One gateway, one upstream server. With several servers behind one address,
  the gateway would have to pick the server per request, and a client id or
  token signed by one server means nothing to another; that is the
  provider's problem to solve (a shared signing key, or the token naming its
  server), not this flag's.

## Allowed and forbidden

Allowed: local MCP that signs as the user; remote MCP that reads under
`check_read`; remote writes as a consented issued agent; compact JSON-AD
on the tool wire; MCP resources keyed by subject; extracting tools from
the assistant so MCP is a projection.

Forbidden: OAuth/OIDC Bearer on `/commit` or WS `AUTH`; the node signing
as the user's root because an MCP tool was called; a second tool list in
Rust that drifts from `useAtomicTools`; extending `tauri-plugin-mcp-bridge`
into a data API; storing compact JSON-AD; stdio OAuth.

## Open questions

- **Dogfood.** Should the in-app assistant call the same MCP server once
  it exists, or keep a direct `Store` path? Direct is faster and works
  offline; MCP-only is one surface. Recommend: keep the extracted library
  as the in-process path; MCP is the out-of-process projection.
- **Scope granularity.** Drive-level read/write is enough for v1 remote.
  Resource-level scopes wait until they have a UI that is not a lie.
- **Where compact lives.** TS module now; `format=compact` on the node
  next; do not twin the resolver. Runtime-boundary C: Rust-authoritative
  for ingest, TS may keep the first MCP binary.
- **Flutter / mobile.** Out of v1. Local MCP is a desktop/CLI concern.

## Consequences for open PRs

- **#1310** (OIDC retarget) — merge-as-is for human login. Do not stretch
  it into MCP auth. If remote MCP later uses the operator IdP as AS, that
  is an adapter on top of D2's advertised issuer, not a change to D1.
- **#1275** (issued agents, closed) — the AS + issued-agent slice is what
  remote MCP writes wait on. Reopen or fold into #1307 rather than
  designing a parallel "MCP user".
- **#1307** (plugin model) — issued-agent-on-the-node is the write
  identity remote MCP should reuse. MCP must not mint a second wrapped-key
  tree.
- **#1259** (OpenAI-compatible inference) — unrelated. Keep BYOK
  browser→provider; an MCP server is not a chat completions proxy.
- **#1258** — superseded by #1259; ignore.
- json-ad-compact phase 3 (`create_table.rows` on `fromCompact`) is
  independent and should land before a table-creating MCP tool is
  advertised as stable.
)
