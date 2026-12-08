# A shell for agents

Idea (Joep, 6 Dec 2026): treat Atomic as an operating system for agents.
Resources are the files, classes the file types, rights the permissions, Loro
the history, app exports the programs. What an agent lacks is the place to
combine them in one line: a shell. "Is Bash All You Need?" (arXiv 2609.11999)
found bash-only agents beating typed tools with 19 to 72% fewer tokens.

Design: bash grammar and familiar commands, no new language; pipes carry one
JSON object per line; an app export is a command whose flags are the
properties of its input class; the shell, the built-in commands and the data
verbs live once in `atomic_lib`, apps stay JS.

We measure before building more. Decision rule: the shell goes ahead when the
bash variant passes at least as often as the MCP variant and uses at least 20%
fewer tokens, on two models.

## Steps

- [x] `atomic-cli` as the Unix-style tool: `ls`, `cat`, `query`, `set`,
      `create`, `destroy`, `share`, `call`, `log`, `revert`, NDJSON in pipes.
- [x] `tools/agent-bench`: 27 tasks on a seeded drive, variants `mcp` and
      `bash`, graded on the end state of the drive.
- [x] Keyless model access for CI: Workload Identity Federation in the
      harness (`lib/models/credentials.mjs`), a Docker sandbox for the bash
      variant (`--sandbox docker`), a token budget (`--max-total-tokens`),
      and `.github/workflows/agent-bench.yml` (manual, develop only).
- [x] Set up the federation rule and the four repository variables (see the
      agent-bench README, "Running in CI"), then a first dispatch with one
      task to prove the exchange.
- [x] First live round: Opus 5.5, 20 shared tasks x 3 runs (Agent bench run
      48025208613). Results below; its three defects are fixed.
- [ ] Rerun Opus 5.5 after the fixes, then a second model; read failed
      transcripts, fix one thing, rerun.
- [x] The shell in `atomic_lib` (`shell`, feature `shell`): parser,
      interpreter, text commands, jq, budgets. Builds for wasm32.
- [x] The data verbs in `atomic_lib` (`verbs`), one implementation behind a
      `Backend`; `atomic-cli` runs them over HTTP, the shell on a `Db`.
- [x] One MCP tool `sh` on the server, next to the typed tools.
- [x] Bench variant `sh` (the MCP tool, nothing else), `compare` for three
      files, `variants: sh | all` in the workflow.
- [x] The bash failures on the history tasks: `log` lists every edit and says
      what it changed (see "History tasks" below).
- [ ] Run `sh` against a real model (workflow, `variants: all`) and read the
      transcripts for commands the shell lacks.
- [ ] The shell in the browser (WASM export, the assistant's tool) and in
      Flutter (bridge call). The lib side builds for wasm32; nothing calls it
      there yet.
- [ ] Move the remaining CLI-only commands onto the verbs or drop them
      (`get`, `new`, `edit`, `schema`), and make the typed MCP tools thin
      wrappers or retire them once `sh` has won on two models.
- [ ] Criterion bench for an export call (`call_export`); reuse instances if
      the overhead is above 1 ms.
- [ ] If bash wins: exports as resources with classes as signatures
      (`host-abi.md` step 5), QuickJS modules may export, the assistant and
      Flutter get the `sh` tool too and the three duplicated tool sets go.
- [ ] If not: keep the typed tools; exports as resources so the assistant and
      Cmd+K can call app functions.

## First round (Opus 5.5, run 48025208613)

On the 20 tasks both variants ran (apps skip for both, history for MCP), 3
runs each: **bash passed 93% (56 of 60), MCP 85% (51 of 60), and bash used
45% fewer tokens per run** (about 45k against 82k; turns 7.2 against 6.6).
That meets the decision rule on one model. Three defects distorted it:

- **Checker too strict.** `find-overdue-report` failed 6 of 6 in both
  variants, and bash `find-anna-open` once, on right answers: the model
  listed the names, then named the tasks that did not count ("two others
  are past due but done: ..."). The tasks graded by `exactNames` now ask for
  an `ANSWER:` line followed by the names, and only that part is graded.
- **`atomic-cli search` failed on every query** ("Requested subject not
  found in returned resources"): the Rust client compared the endpoint's
  subject without its query string with the URL it asked for. Fixed; search
  now prints `ls`-style lines scoped to the configured drive. The bash runs
  fell back to `ls` and `cat`, so this cost turns, not passes.
- **MCP `search` found no person or project.** The bench ontology (from JSON
  Schema, `ensure_ontology`) gives `name` its own `atomic:prop:` Property,
  which the search index did not read, so those resources had no searchable
  text. And an unscoped search ranked every drive on the server, then
  dropped what the agent could not read, so with many seeded workspaces a
  common word ("Finance") found nothing. The other six MCP failures trace
  to this: in `rights-share-read` (3) and `rights-revoke` (2) the model
  could not find Bram's agent and stopped without a change, and one
  `rights-share-edit` ran out of turns searching. Bash lost no runs besides
  the four checker false negatives. The index now reads an ontology's own `name`, `title`
  and `description`; MCP search defaults to the shared drives.

Also: the bash variant spent its first turn on `atomic-cli --help` in every
run; its system prompt now has a 15-line command overview.

## The shell in `atomic_lib`

`atomic_lib::shell` is a small bash: `Shell<H: Host>` parses a script and
runs it with built-in commands only. `Host` is where the data verbs come in;
`NoHost` has none. A run returns `ShellResult { stdout, stderr, output,
exit_code, truncated }`, where `output` is both streams in the order they
were written, cut to the output limit with a notice.

**Parser.** We wrote a recursive-descent parser for the subset of bash that
models actually write, instead of taking `brush-parser` or `conch-parser`.
Those crates give a full bash syntax tree but no interpreter we can use: their
execution side spawns processes and touches the file system, which is exactly
what this shell must not do, so we would have had to write the interpreter
anyway and carry a large grammar we then refuse at run time. Our own parser
is about a thousand lines, has no dependencies, builds for wasm32 and says in
plain words which construct it does not know.

**What it runs.** Pipes, `;`, `&&`, `||`, `!`, variables and `${...}`
expansions, `$(...)` and backticks, `$((...))`, quoting, globs on scratch
files, `for`, `while`, `until`, `if`, `case`, functions with `local`, `[[ ]]`
and `[ ]`, redirects (`>`, `>>`, `<`, `2>&1`, `<<EOF`, `<<<`), `set -euo
pipefail`, `xargs`, `eval`, `read`. Text commands: `jq` (the `jaq` crates),
`grep`, `sed` (s, d, p, q), `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `tr`,
`echo`, `printf`, `cat`, `test`, `true`, `false`, `seq`, `date`, `basename`,
`tee`, `rev`, `nl`, `paste -s`. Every command takes `--help`; `help` lists
them. `atomic-cli VERB` is an alias for `VERB`, so a script written for the
CLI runs as it is.

**No outside.** There is no file system, no process and no network. Files
written with `>` live in a scratch space in memory (`Files`), which a caller
may keep between runs. The environment of the host process is not visible:
`env`, `$HOME`, `jq env` and `$ENV` are empty.

**Budgets** (`Limits`, defaults for one tool call): script 256 KiB, 20,000
commands, 10,000 loop iterations, 20 s, 16,000 bytes of output, 4 MiB per
pipe buffer or variable, 4 MiB and 64 scratch files, call depth 32. Over a
budget the script stops with exit code 124 and a line that says which one.
jq has its own: every definition and the program are rewritten to count steps
(2 million), check a 5 s deadline and weigh the values they build (16 MiB),
so `reduce range(40) as $i ("x"; . + .)` or a shared value walked 2^40 times
ends with an error. `def` in a jq program is refused for now.

## The verbs

`atomic_lib::verbs` holds `ls`, `cat` (`--text`, `--at`), `query`, `search`,
`create`, `set`, `remove`, `destroy`, `share`, `call`, `log` and `revert`
once: argument parsing (`verbs::run`), help text (`verbs::HELP`,
`verbs::help`), output (NDJSON keyed by shortname) and error sentences. They
are written against two small traits:

- `Backend`: where the data is and who acts. `get_json`, `query`, `search`,
  `fetch`, `post_commit`, `signers`, `call_export`, `exports`, plus the
  agent, the default drive and the command prefix for hints (`atomic-cli `
  in the CLI, nothing in the shell).
- `Io`: `line` (stdout), `note` (stderr), `stdin`.

Two backends exist. `RemoteBackend` (in `cli/`) talks HTTP to a server, as
the CLI did before. `DbBackend` (feature `db`) works on a `Db` in the same
process as one agent: reads go through the rights check for that agent, a
commit is signed only when the backend was given a signer, and it reads
through `LocalStore`, a view of the `Db` that never fetches a subject it does
not hold (a plain `Db::get_resource` would go to the network for an unknown
URL). `ShellHost<B>` turns any backend into the shell's `Host`.

## The `sh` MCP tool

`server/src/mcp/sh.rs`. Input `{script}`; the answer is the output as a
terminal shows it, with `[exit code: N]` when it is not 0. It runs as the
connection's issued agent: a `DbBackend` for that agent, with a signer only
when the person allowed editing, every commit counted against the write rate
limit, and `call` limited to the exports the connection is offered as tools.
`$DRIVE` is the first shared drive the connection may edit (else the first
shared one), `$DRIVES` all of them, `$AGENT` the agent. Scripts run on the
blocking pool, four at a time, 10 s each; scratch files are kept per
connection (512 KiB, 32 files, 30 minutes, 128 connections). The typed tools
stay; `tools/list` ends with `sh`.

## History tasks

In the first round `history-what-changed` and `history-restore-doc` failed
for bash because `log` did not show the edits. Two causes:

- `write_document_text` (`lib/src/document_markdown.rs`) committed the body
  change by itself, without a message, before the commit that carries the
  version token. `versions()` put every change without a message in one
  bucket, so of all body edits only the newest was a version. Now the body
  change rides in the signed commit, and a change without a message is a
  version of its own.
- `log` gave `{version, signer, time}` and nothing about the content, so
  "what changed last week" needed a `cat` per version that did not exist.
  `log` rows now have `changed`: `{from, to}` per property, `text` for a
  document body, long values cut. `cat --at VERSION` prints a resource as it
  was, without changing anything.

## What the shell does not have

Seen in the bash transcripts of the first round, or likely from a model, and
not there. Each fails with "command not found" (127) or a syntax error (2)
that names it, so a model can route around it:

- other programs: `awk`, `perl`, `python3`, `node`, `curl`, `wget`, `diff`,
  `bc`, `od`, `strings`, `md5sum`, `find`;
- arrays (`a=(1 2)`, `${a[@]}`, `${BASH_REMATCH[1]}`, `read -a`), `select`,
  `coproc`, background jobs (`&`, `wait`), indirect expansion (`${!name}`);
- `sed` beyond `s`, `d`, `p`, `q` and line or pattern addresses; `paste`
  without `-s`; time zones in `date` (UTC only);
- jq `def`, modules and `import`, `input_filename`, `$__loc__`, `tostream`
  and `fromstream`;
- the sides of a pipe and `$(...)` run in the shell itself, so
  `echo a | read x` and `$(x=2)` change the caller's variables (in bash they
  do not). `( ... )` is isolated.

awk is the one to watch: models reach for it to sum a column. `jq -s` does
the same, and the tool description says to pipe into jq.

## Timings

In-process, release build, a drive with 50 folders (the ignored test
`verbs::tests::timings` prints them): an empty script 1.5 µs, `echo | tr`
3.5 µs, `jq .a` on one object 0.7 ms (jq compiles its guarded prelude on
every call), `cat SUBJECT` 0.9 ms, `ls --limit 1` 2.8 ms, `ls --limit 5`
4.4 ms, `query --class folder --limit 50` 46 ms. A read verb costs about
0.3 ms per row to read and another 0.6 ms per row to key it by shortname
(a property lookup per key, not cached). That is the first thing to make
faster: the 5 ms budget holds for one resource, not for fifty.

## Open ends of the shell

- jq weighs every value a program builds, which makes a `reduce` that grows
  one array or object quadratic. It is bounded by the 5 s deadline; a
  100,000 step accumulation fails where real jq would not.
- On wasm32 jq runs on the caller's stack (no thread with a large stack), so
  very deep recursion inside a jq program can overflow there. The input
  depth is capped at 256 either way.
- The server runs a script on a blocking thread until its budget ends; a
  client that disconnects does not cancel it.
- `query` without `--where` or `--sort` is not limited to the drive (the
  collection's basic path ignores `drive`); with either it is. This is the
  CLI's behaviour too.
- The typed MCP tools still read through the `Db` directly, so a subject on
  another host can make the server fetch it. The shell cannot.
- `cli/` still has `get`, `new`, `edit`, `schema` and the print helpers of
  its own.
- The compiled jq prelude could be kept per thread instead of rebuilt per
  call (0.7 ms each).

## Known gaps

- The CI numbers come from the sandbox image's tool set (no python or curl),
  and every bash call pays a `docker exec` round trip in the latency columns.

- CLI startup is 55 to 275 ms per call, mostly loading built-in ontologies
  that reading a resource needs. Lazy loading needs a store change in the lib.
- An app with exports cannot be installed over HTTP (`/plugin-release-package`
  loads every package as a server module), so the three `apps` tasks skip.
- The typed MCP tools have no history tools, so the four `history` tasks
  skip for `mcp` (they run for `sh`).
- `log` shows a signer only where the server kept the attribution (the
  default keeps it for the newest version only).
- The first round's numbers include the three defects above; the rerun
  decides. The overview in the bash prompt also shifts tokens: compare
  against the rerun, not against round one.
- `GET /search` over HTTP without `parents` still ranks the whole server and
  filters on rights afterwards (three times the limit), so on a busy server
  a common word can come back empty. `atomic-cli` and MCP now always scope;
  the app scopes to a drive too.
- The search index reads an ontology's own `name` only when the Property is
  in the store at indexing time. In the browser, resources indexed before
  this change are picked up when next written (the server rebuilds once).
- Readable paths (`/drive/folder/name`) are still strategy
  (`main-drive-and-paths.md`); commands take subjects.
