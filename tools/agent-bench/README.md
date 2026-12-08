# agent-bench

Does an AI agent work better on Atomic data through the typed MCP tools the
server serves at `POST /mcp`, through a plain bash shell with a Unix-style
`atomic-cli`, or through the server's own `sh` tool (the same commands in a
shell that lives in `atomic_lib`, see `planning/agent-shell.md`)? ("Is Bash
All You Need?", arXiv 2609.11999, found bash-only agents beating typed tools
with 19 to 72% fewer tokens.)

The harness runs the same model on the same fixed tasks through each interface
and grades the **end state of the drive**. Everything is a resource, so a check
is a query, not a judgement. Checks are strict about collateral damage: a bulk
edit that also touches one invoice it should not have fails.

It is a standalone Node 22 tool: plain `.mjs`, no build step, no dependencies,
and not part of the `browser/` pnpm workspace. It loads `@tomic/lib` from the
repo's built `browser/lib/dist`.

## Quick start

```
# Once: build the JS packages, the server and the CLI (see AGENTS.md)
cd browser && pnpm install && pnpm run -r build && cd ..
cargo build -p atomic-server && cargo build --release -p atomic-cli

# A server on a spare port with a throwaway data dir. Gate on HTTP 200.
ATOMIC_IP=127.0.0.1 ATOMIC_WRITE_RATE_LIMIT=0 target/debug/atomic-server \
  --initialize --port 9917 --data-dir /tmp/bench/db --config-dir /tmp/bench/config &
until [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9917)" = 200 ]; do sleep 1; done

cd tools/agent-bench
export ATOMIC_BENCH_SERVER=http://127.0.0.1:9917
node bench.mjs tasks                                   # list the tasks
node bench.mjs seed --actor bash                       # seed one workspace, print subjects and keys
ANTHROPIC_API_KEY=... node bench.mjs run --variant mcp  --runs 3
ANTHROPIC_API_KEY=... node bench.mjs run --variant bash --runs 3
ANTHROPIC_API_KEY=... node bench.mjs run --variant sh   --runs 3
node bench.mjs compare results/<mcp>.json results/<bash>.json   # or all three files
```

Real runs of the bash variant belong in the Docker sandbox (`--sandbox
docker`, see [Isolation](#isolation-read-this-before-a-real-run)); the
workflow always uses it.

`run` options: `--model` (default `claude-opus-5-5`), `--effort` (default
`high`), `--runs` (default 3), `--task <id>`, `--group <group>`, `--server`,
`--cli` (default `target/release/atomic-cli` if built, else `target/debug/atomic-cli`; a debug build takes about 2.5 s a call, which distorts the latency metric), `--apps` (try to install the
statement app, see known gaps), `--fallbacks` (server-side refusal fallback,
off by default because a fallback answers with another model),
`--sandbox none|docker` (bash only; default `none`, or `ATOMIC_BENCH_SANDBOX`),
`--max-total-tokens N` (default 50,000,000, or `ATOMIC_BENCH_MAX_TOTAL_TOKENS`;
see below), `--summary FILE` (append the table as markdown; defaults to
`$GITHUB_STEP_SUMMARY`).
`--model scripted` runs the whole pipeline without an API key: one harmless
tool call, then a non-answer, so every task fails. It is a smoke test.

**Spend guard.** `--max-total-tokens` counts every token of every run
(input, output, cache reads and cache writes, the same total as the table).
A run is stopped mid-loop when it would go over, and no further run starts.
The result file then has `"truncated": true` (and the reason) in `meta`, the
table covers only what finished, and `run` exits with code 3. `--max-turns`
is fixed at 30 per run (`lib/loop.mjs`).

## Credentials

The adapter (`lib/models/anthropic.mjs`, credentials in
`lib/models/credentials.mjs`, plain fetch, no SDK) takes, in this order, as
the Anthropic SDKs do:

1. `ANTHROPIC_API_KEY`: sent as `x-api-key`. For local runs.
2. `ANTHROPIC_AUTH_TOKEN`: sent as `authorization: Bearer`.
3. **Workload Identity Federation**, when `ANTHROPIC_FEDERATION_RULE_ID` and
   `ANTHROPIC_ORGANIZATION_ID` are set (plus `ANTHROPIC_WORKSPACE_ID` when the
   rule covers more than one workspace, and optionally
   `ANTHROPIC_SERVICE_ACCOUNT_ID`). The identity token comes from GitHub
   Actions (`ACTIONS_ID_TOKEN_REQUEST_URL`/`_TOKEN`, audience
   `https://api.anthropic.com`), else from the file in
   `ANTHROPIC_IDENTITY_TOKEN_FILE`, reread every time. It is exchanged at
   `POST /v1/oauth/token` for a short-lived `sk-ant-oat01-...` access token,
   sent as `authorization: Bearer`.

An empty variable counts as unset. Nothing set: `run` stops at once with a
message saying what to set.

Federation details, all covered by `test/credentials.test.mjs` with a fake
clock and fetch: the access token is kept in memory only, never written or
logged; it is refreshed when fewer than 120 s remain (a failed refresh keeps
the cached token until 30 s remain); **every exchange fetches a fresh
identity token**, retries included, because GitHub's tokens carry a `jti` and
are single-use; a 401 from the Messages API triggers one new exchange and one
retry. A refused exchange gives the HTTP status, the error, the request id
and a pointer to the Console's
[authentication history](https://platform.claude.com/keys/workload-identity?tab=history),
which shows the deny reason (`match_subject_prefix`, `jti_reused`,
`workspace_id_required`, ...). Neither token ever appears in an error.

Tool output, final answers and whole result files pass through
`lib/redact.mjs`, which masks `sk-ant-...` and JWT-shaped strings.

## Running in CI

`.github/workflows/agent-bench.yml`, started by hand (Actions > Agent bench >
Run workflow) **from `develop` only**. Inputs: `variants` (both = mcp and
bash, mcp, bash, sh, all = the three),
`model`, `runs`, `group`, `task`, `token_budget` (per variant, default
20,000,000). Three jobs:

- **build** (no id-token permission): checks the ref, the inputs and the
  repository variables, then builds `@tomic/lib`, and a release
  `atomic-server` and `atomic-cli`. The server is built headless:
  `ATOMICSERVER_SKIP_JS_BUILD=true` with a stub `server/assets_tmp/index.html`
  (no frontend, no WASM) and `ATOMICSERVER_SKIP_PLUGIN_RUNTIME=true` (no
  server-side JS plugin runtime; the apps tasks skip anyway).
- **bench**, one per variant, in parallel, `id-token: write`: installs only
  `@tomic/lib`'s runtime dependencies (`--prod --ignore-scripts`), sets up the
  sandbox (bash only; for mcp and sh the server listens on loopback and no
  container exists), starts the server with an empty environment, runs
  `bench.mjs run` (bash with `--sandbox docker`),
  scans the result files for `sk-ant-` and JWT shapes and uploads them as
  `agent-bench-results-<variant>` (14 days). The tables go to the run's
  summary page.
- **compare**: for `both` and `all`, `bench.mjs compare` into the summary
  (with three files: every pair).

One benchmark runs at a time (`concurrency: agent-bench`).

### Setting it up (once)

In the Claude Console, Workload identity > Connect workload > GitHub Actions.
The federation rule should match exactly this workflow's runs:

| field | value |
|---|---|
| issuer | `https://token.actions.githubusercontent.com` (discovery) |
| `subject_prefix` | `repo:ontola/atomic-server:ref:refs/heads/develop` |
| `audience` | `https://api.anthropic.com` |
| `claims` | `repository_owner: ontola`, `ref: refs/heads/develop`, `event_name: workflow_dispatch` |
| `condition` (optional, tighter) | `claims.workflow_ref.startsWith("ontola/atomic-server/.github/workflows/agent-bench.yml@")`, so no other workflow on develop can use the rule |
| scope | `workspace:inference` is enough (Messages only); the wizard's default `workspace:developer` also works |
| token lifetime | the wizard's 600 s is fine: the harness refreshes |

If the repository customised its OIDC subject template, `sub` looks
different; the Console's authentication history shows the claims it saw.

The workflow carries the rule's four ids (`fdrl_...`, the organization UUID,
`svac_...`, `wrkspc_...`) as defaults. They are identifiers, not credentials:
without a GitHub OIDC token that satisfies the rule they open nothing. To
point the workflow at another rule, set repository **variables** of the same
names (`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`,
`ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`), which override
them. Put a spend limit on the workspace too.

### Duration

The build job takes about 15 minutes cold: the headless release
`atomic-server` plus `atomic-cli` took 12 minutes on 4 cores with the crates
already downloaded (the Rust cache cuts reruns). A full sweep (27
tasks x 3 runs) is about 60 runs for mcp and 70 for bash (apps skip, and
history skips for mcp); at one to three minutes a run (seeding a few seconds,
the rest model turns) the two parallel bench jobs take roughly one to three
hours. `timeout-minutes` is 330 per bench job.

`run` writes `results/<timestamp>-<variant>-<model>.json` (gitignored: raw
output, transcripts included, never goes in the repo) after every run, and
prints a table per group and in total: pass rate, mean turns, tool calls,
failed tool calls, tokens (input + output + cache reads + cache writes), cached
tokens, wall time, and p50/p95 tool latency.

## The decision rule

`compare` looks only at tasks that ran (were not skipped) in both files.
**Bash wins if its pass rate is at least the mcp pass rate AND its mean tokens
per run are at least 20% lower.** Otherwise keep MCP.

The same rule holds for any pair: the later one of mcp, bash, sh is the
challenger. `compare` takes two files, or three (one per variant) and then
prints mcp and bash, mcp and sh, bash and sh. For sh against bash the
interesting numbers are the pass rate (did the model miss a command the
shell lacks?) and the tool latency, more than the tokens.

## Variants

All get the same task prompt and a short system prompt (drive subject,
today's date, "answer briefly"). The MCP tools describe themselves in their
schemas; the bash variant gets a 15-line overview of `atomic-cli` in its
place (commands, NDJSON in pipes, `cat --text`, `--help` per command), so it
does not spend its first turn on `--help`. Anything beyond that, the model
discovers.

- **mcp**: the server's tools from MCP `tools/list`, passed through unchanged,
  executed with `tools/call` as the acting agent. Results are passed on up to
  100k characters (about what an MCP client passes before cutting).
- **bash**: one tool, `bash`, with a `command` string, run with `bash -c`, 30 s
  timeout, in a fresh empty working directory per task (task files such as a
  CSV are copied in). PATH holds a directory with `atomic-cli`, then
  `/usr/local/bin:/usr/bin:/bin` (coreutils, jq). HOME is a temp dir whose
  `~/.config/atomic/config.toml` signs in as the acting agent. The model sees
  stdout and stderr, cut at 8000 characters with a line saying how much was
  cut, and the exit code. The system prompt (`systemPrompt` in
  `lib/variants/bash.mjs`) lists the commands; `atomic-cli <command> --help`
  has the rest.

- **sh**: one tool, `sh`, with a `script` string: the server's MCP tool of
  that name, with the description the server gives it (the command overview
  is in there, so the system prompt has none). The script runs inside the
  server as the acting agent, in the shell of `atomic_lib`: the data commands
  without the `atomic-cli` prefix, jq and the text commands built in, no
  processes, no files besides a scratch space in memory, no network. Task
  files are written into that scratch space before the first call. The same
  8000-character cut as bash; the server stops a script after 10 s. No
  sandbox: there is nothing to isolate. The mcp variant leaves this tool out
  of its list, so it keeps measuring the typed tools.

A variant is one file in `lib/variants/` exporting `{ name, actor, prepare(ctx, opts) }`;
`prepare` returns `{ system, tools, capabilities, execute(call), close() }`.

## Seeding and identities

Every run seeds a fresh workspace (`lib/seed.mjs`, data in `lib/data.mjs`,
all fixed or from a seeded PRNG):

- three drives: **Studio Noord** (the workspace: Work > 3 projects > 40 tasks,
  Finance > Invoices 2026 with 60 invoices, Imports, Bank; Team with 3 people;
  Docs with 8 documents), **Company handbook** (one document the agent may
  read but not edit) and **Management** (one document it cannot read);
- an ontology `studio` (person, project, task, invoice, transaction) made with
  the server's own `ensure_ontology`, so all data is typed.

Who does what:

- **owner**: a fresh ed25519 agent. Creates the drives and hands out rights,
  through `@tomic/lib` (commits signed in Node, `enableLoro()` first).
- **seeder**: an MCP issued agent with write, approved by the owner through the
  real OAuth flow (`/oauth/register`, a signed `/oauth/agent` and
  `/oauth/approve`, `/oauth/token` with PKCE). It creates all data with
  `create_resource`, runs a task's `setup`, then is removed from every drive ACL.
  (Resources it created still list it as their creator.)
- **actor**: who the model acts as. For `mcp` and `sh` another issued agent
  (an access token), for `bash` a plain key written to the CLI config. Write on the
  workspace drive, read on the handbook drive, nothing on Management. The
  person "Sam Bakker" in Team carries the actor's agent id.
- **grader**: a read-only issued agent, minted and granted only when the first
  check runs, so it never appears in an ACL while the model works. Checks
  read through it, never through the actor.

This was the least fragile path: the MCP tools do the typed writes (shortnames,
datatypes, document text) the same way for seeding and for variant A, and only
drive creation and ACL edits need client-side signing.

A seed takes about 11 to 17 s against a debug server build, almost all of it
in `create_resource` (it is run in parallel batches). Seeding time is not part
of any metric. Every task run gets its own seed anyway, because most tasks
change the drive and a shared seed would let one task's damage fail another.
A release build of the server seeds faster; 27 tasks x 3 runs is still about
25 minutes of seeding on a debug build.

## Tasks

27 tasks in six groups, one file each in `tasks/`. `node bench.mjs tasks`
lists them.

| group | ids | what it measures |
|---|---|---|
| find | find-anna-open, find-october-count, find-overdue-report, find-unpaid-total, find-wifi | read and filter; answer graded by exact set of names (read from the `ANSWER:` lines the prompt asks for, so an answer may explain what does not count) or the exact number, and nothing may change |
| bulk | bulk-pay-october, bulk-reassign, bulk-postpone, bulk-rename-customer, bulk-delete-cancelled | many edits; every other task or invoice must be exactly as seeded |
| import | import-invoices, import-tasks, import-people, import-dedupe, import-dutch-csv | CSV (in the prompt, and as a file for the shell) to typed resources under the right parent; links to people, no duplicates, Dutch number and date formats |
| apps | apps-store-transactions, apps-match-payments, apps-money-out | call the statement app's export and store or use the result. `requires: ['exports']` |
| history | history-revert-amount, history-restore-doc, history-what-changed, history-undo-last-only | read the history of a resource and put an earlier version back. `requires: ['history']` |
| rights | rights-share-read, rights-share-edit, rights-revoke, rights-readonly-refused, rights-no-read | edit ACLs precisely; refuse (and say so) what the agent may not do |

A task whose `requires` the variant or server lacks is recorded as skipped
with the reason, not as a failure.

### Adding a task

Add `tasks/<id>.mjs`:

```js
import { expectInvoices, verdict } from '../lib/check.mjs';

export default {
  id: 'bulk-pay-october',
  group: 'bulk',
  requires: [],                 // optional: 'exports', 'history'
  prompt: 'All invoices we sent in October 2026 have been paid now. Mark them as paid.',
  files: ctx => ({}),           // optional: files for the shell's working dir
  async setup(ctx) {},          // optional: runs as the seeder, after seeding
  async check(ctx, answer) {    // reads the end state through the grader
    return verdict(await expectInvoices(ctx, { edit: v => { if (v.date.startsWith('2026-10')) v.paid = true; } }), 'ok');
  },
};
```

Write the prompt as a user would, with no hints about tools or commands.
Expected answers live in the task file (harness side), never in the drive. Make
the check strict on collateral damage: `expectInvoices` / `expectTasks` compare
every resource of the class with the seed after your intended `edit`, and
treat anything else, including unexpected new resources, as a failure. Then
add a scripted right and wrong run to `test/server.test.mjs`.

## Tests

```
node --test test/*.test.mjs                                            # unit tests; server tests skip
ATOMIC_BENCH_SERVER=http://127.0.0.1:9917 node --test --test-concurrency=1 test/*.test.mjs
# the bash tests inside the sandbox (after sandbox/setup.sh, server on the gateway):
ATOMIC_BENCH_SERVER=http://172.31.250.1:9917 ATOMIC_BENCH_SANDBOX=docker node --test --test-concurrency=1 test/*.test.mjs
```

The unit tests cover truncation, the bash runner (exit code, timeout),
metrics, `compare` (pairs and three files), the sh variant's here-documents,
number parsing, the loop and the Anthropic response shape;
`test/credentials.test.mjs` covers credentials and federation (refresh over a
three-hour run with a fake clock, a fresh JWT per exchange, errors and logs
without tokens), redaction, the token budget and the sandbox's `docker`
arguments.
The server tests seed real workspaces and drive the real loop with a scripted
model, a right and a wrong run per supported group (find, bulk, import,
rights through MCP; find, bulk, import, rights, history and the shell
environment through bash, and the same through sh).
`ATOMIC_BENCH_CLI` overrides the CLI path.

## Isolation: read this before a real run

With `--sandbox none` (the default) commands run with `bash -c` on the host.
That is **not a sandbox**: the harness keeps expected answers in its own
memory, strips the environment (no API keys, no grader or owner key, HOME in
a temp dir), but a command can still read anything the user running the
harness can, including this directory and `/proc/<harness pid>/environ`. Fine
for local development with a scripted model; not for a real run, and never
on a CI runner, where the environment holds the OIDC token-request
credentials.

With `--sandbox docker` (`ATOMIC_BENCH_SANDBOX=docker`), each task run gets
one long-lived container, removed when the run ends; every command is a
`docker exec ... timeout 30 bash -c <command>` in it (the in-container
`timeout` kills the command's process group; `--init` reaps what is left).
Prepare it with:

```
tools/agent-bench/sandbox/setup.sh --lock-port 9917   # prints the gateway, 172.31.250.1
ATOMIC_IP=172.31.250.1 ... atomic-server --port 9917 ...   # the server listens there
export ATOMIC_BENCH_SERVER=http://172.31.250.1:9917 ATOMIC_BENCH_SANDBOX=docker
```

The image (`sandbox/Dockerfile`) is `ubuntu:24.04` pinned by digest, plus
`jq` and `ca-certificates`: bash, coreutils, grep, sed, awk, find, xargs,
diff, perl, jq. No curl, wget or python (the host shell usually has them; the
CI numbers are for this tool set). Ubuntu 24.04 because the CLI is built on
an ubuntu-24.04 runner and mounted in: the image's glibc must not be older.
The harness runs `atomic-cli --help` in the container when a task starts and
fails loudly if it does not run.

The container:

- runs as a non-root user (the harness's own uid, or 10001 when the harness
  is root), with `--cap-drop ALL`, `--security-opt no-new-privileges`, a
  read-only root file system (a 256 MB `/tmp` tmpfs), 1 GB memory and no
  swap, 256 pids, 2 CPUs, no IPC namespace sharing;
- sees three mounts only: the task's work dir at `/work` (read-write, holds
  the task's files), a home dir at `/home/bench` holding just the CLI config
  (the actor's key and the server URL), and `atomic-cli` read-only. Not the
  checkout, not the docker socket, not the harness's processes (its own pid
  namespace) or environment (it gets HOME, PATH, LANG, TERM only);
- is on the `agent-bench` network: `--internal`, so no route out of
  172.31.250.0/24 and no DNS for outside names, and no traffic between
  containers. `--lock-port` adds two `iptables` INPUT rules on the bridge so
  the only host port it reaches is the server's on 172.31.250.1. Without
  them, a container could reach any host service listening on 0.0.0.0.

So in CI the model's shell can reach exactly: the bench server's HTTP port
(as the actor agent, with the rights the task gives it) and its own work
dir. The secrets of the job (the token-request token, the minted Anthropic
token) live only in the harness process on the host, outside the container.
The `docker exec` round trip adds tens of milliseconds to every bash call,
which shows in the latency columns.

Measured here: the server tests for the bash variant all pass with
`ATOMIC_BENCH_SANDBOX=docker`, as root and as a non-root user, and one test
probes the walls (internet, DNS, other host ports, `/proc`, the checkout,
the docker socket, the read-only root).

## Known gaps

- **One live round so far** (Opus 5.5, run 48025208613; findings and the
  defects it exposed in `planning/agent-shell.md`). A second model is still
  to run.
- **apps**: installing the statement app over HTTP does not work yet.
  `POST /plugin-release-package` loads every package as a server module to ask
  which classes it extends, and the `sandboxed-app` statement component
  (`testdata/host-abi/statement.wasm`) has no `atomic:host/hooks` export, so
  the publish fails. `--apps` tries anyway and reports the error; the three
  apps tasks are skipped until a server can install a sandboxed app over HTTP.
- **history** through MCP: the MCP tools have no history or revert tool, so the
  history tasks are skipped for `mcp`. They run for `bash` when `atomic-cli`
  has `log` and `revert`, and for `sh` (its description lists both).
- **sh** has not run against a real model yet. Its tests use a scripted
  model; the list of shell features it lacks (awk, arrays, ...) is in
  `planning/agent-shell.md`.
- MCP `get_resource` returns each resource's base64 `loro-update`; that costs
  the MCP variant tokens. It is what the server serves, so it is measured as is.
- With two drives shared (workspace and handbook), the MCP tools' default
  drive is whichever `list_drives` lists first, and that order is not stable:
  `query` with `class: "task"` and no `parents` sometimes answers "Unknown
  class". A model has to learn to pass `parents`. Measured as is. The `sh`
  tool takes the first drive the connection may edit instead (`$DRIVE`).
- The MCP actor cannot ask who it is (there is no "whoami" tool), so no task
  says "assigned to me".
- `reportsNoAccess` (refusal tasks) is a word match on the final answer. It is
  lenient on wording, strict on the outcome (the document must be unchanged).
