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
- [x] The shell in the browser: `ClientDb.sh` in the WASM crate, `runShell`
      in `@tomic/lib`, and a tool `sh` for the in-app assistant (see "The
      shell in the browser").
- [x] Remove the assistant's typed data tools the shell covers: six in
      TypeScript, two in Dart (see "Which typed tools went, and which stayed").
- [ ] `browser/` plus the Dart packages are not yet smaller than before the
      shell (see the count in that section). Next candidates are listed there.
- [x] The shell in Flutter: `atomic_lib::host::shell`, bridge call
      `run_shell`, and the app's assistant has `sh` instead of its two
      Dart tools (see "The shell in Flutter").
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
pipefail`, `xargs`, `read`. Text commands: `jq` (the `jaq` crates), `grep`,
`sed` (s, d, p, q), `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `tr`,
`echo`, `printf`, `cat`, `test`, `true`, `false`, `date`, `base64`, `tee`,
`ls`, `rm`, `mkdir` and `sleep` (both do nothing), `which`. Every command
takes `--help`; `help` lists them. `atomic-cli VERB` is an alias for `VERB`,
so a script written for the CLI runs as it is. The table under "Commands and
the bench" says why each one is there.

**No outside.** There is no file system, no process and no network. Files
written with `>` live in a scratch space in memory (`Files`), which a caller
may keep between runs. The environment of the host process is not visible:
`env`, `$HOME`, `jq env` and `$ENV` are empty.

## Limits

A script is written by a model that may be steered by the data it reads, and
it runs inside the server. So no script may crash the process, run on past
its deadline or hold memory without a bound. Over a budget the script stops
with exit code 124 and a line that says which one.

`Limits` (the defaults; the `sh` tool's value where it differs):

| what | limit |
| --- | --- |
| script | 256 KiB (`sh`: 64 KiB) |
| time for the whole script, jq included | 20 s (`sh`: 10 s) |
| commands | 20,000 |
| loop iterations | 10,000 |
| returned output | 16,000 bytes, cut with a notice |
| one pipe buffer, variable, word list or command's input | 4 MiB |
| scratch files | 4 MiB, 64 files (`sh`: 512 KiB, 32 files) |
| function call depth | 32 |

Fixed, in the code:

| what | limit | where |
| --- | --- | --- |
| nesting of anything that recurses: lists, `$(...)`, `${...}`, `[[ ]]`, `test`, `$((...))`, jq brackets | 200 (40 on wasm32) | `MAX_DEPTH` |
| stack of the thread a script runs on (not wasm32) | 64 MiB; the deepest script uses under 2 MiB | `on_stack` |
| arithmetic expression | 10,000 characters | `arith::MAX_CHARS` |
| variables | 10,000 | `interp::MAX_VARS` |
| words from one brace expansion | 10,000, and 4 MiB together; 64 plain `{` in a word | `BRACE_WORDS`, `BRACE_PLAIN` |
| printf width | the buffer; precision 1000 | `text::MAX_PRECISION` |
| a pattern (glob, grep, sed, jq) | 64 KiB of text, 2 MiB compiled | `pattern` |
| one pattern search | 4 MiB of (bytes x compiled KiB): a heavy pattern is refused on a long line | `pattern::WORK` |
| `tr` set | 70,000 characters | `TR_SET_CHARS` |
| `sed` script | 100 commands | `SED_COMMANDS` |
| `sort -k` | 16 keys | `SORT_KEYS` |
| path of a scratch file | 1024 bytes | `MAX_PATH_BYTES` |
| items for `xargs` | what fits a command line of the buffer size | `interp::xargs` |
| jq program | 16 KiB | `jq::MAX_PROGRAM_BYTES` |
| jq steps | 2 million, and 5 s inside the script's deadline | `jq::STEPS` |
| a value jq builds or reads | 16 MiB as a value (not as text) | `jq::MAX_WEIGHT` |
| jq input nesting | 256 | `jq::MAX_NESTING` |
| jq numbers | 300 digits when read, whole numbers 1024 bits | `MAX_DIGITS`, `MAX_INT_BITS` |
| a text jq takes apart at once (`explode`, `indices`, `fromjson`) | 1 MiB | `MAX_APART_BYTES` |
| rows from one data command in a script | 2,000 | `verbs::host::MOST_ROWS` |
| memory one script holds, and one jq program | 256 MiB, measured (needs `shell::Counted` as the allocator) | `shell::MAX_HELD_BYTES` |

**How the deadline is kept.** A thread cannot be stopped from outside, so
the shell reads the clock itself: between commands, in every loop over
lines, files, fields or matches inside a command, inside expansions, in jq
(a counter in every definition and loop) and before every row a data
command reads or writes. The pattern matcher is the `regex` crate: no
backtracking, a search is linear in the text. What cannot be interrupted is
one call into a library: one regex search, one jq native such as `sort` or
`tojson` on one value, one store query. Each is bounded by size instead:
`WORK` for a search, 16 MiB for a jq value, 2,000 rows for a query.

**Worst-case overrun.** The longest uninterruptible piece we know is one
pattern search at the `WORK` limit: 0.58 s in the test profile and 0.45 s
in release on a 4-core cloud machine
(`pattern::tests::the_longest_search_a_pattern_is_allowed_is_short`, which
fails above 1.5 s in release). The tests allow 1 s past the deadline in release and 3 s in
debug (`hardening::one_slow_step_ends_within_the_deadline`, some fifty
scripts whose time goes into one command or one expansion). The property
test runs with a 300 ms deadline; over 48,000 generated scripts in release
(eight seeds of 6,000) the slowest took 465 ms. The server answers a caller
after 10 s + 5 s grace at the latest and says so if the script is still running. A store query is
the piece we measured least: the store reads about 0.3 ms a row (see
Timings), so the 2,000 rows a script may ask for are some 0.6 s that the
deadline cannot interrupt; keying the rows after that can be.

**Memory.** Two things bound it. First, nothing the size of the script's
data is allocated before it is counted: a printf width, a brace range, a
repeat count, a file named 30,000 times, the pieces of a split and the
matches of a regex are all sized first. Second, what a script holds is
measured. Each value has a limit, but a jq program can keep thousands of
values that are each within it (as the keys of `sort_by`, behind `.[] |=`,
in a collection that is only weighed when it is done): 3 GiB from a
40-byte program, before this. `shell::Counted` wraps the program's
allocator and keeps, per thread, what the thread allocated and did not
free. A script runs on its own thread and jq on another; where they read
the clock they look at that number too, and stop above 256 MiB
(`MAX_HELD_BYTES`) with "the script held more than 256 MiB". One library
call can go over by what it allocates itself, a few times a 16 MiB value.
The server installs the allocator in `bin.rs` (one thread-local addition
per allocation); `atomic-cli`, the browser and the desktop app do not, so
there only the per-value limits apply, and `shell::counted()` says which.
The property test counts every allocation of the process and fails a
script that peaks above 320 MiB; the known attacks reach 256 MiB, a
generated script 154 MiB. Four scripts run at once, so the server's worst
case is a little over 1 GiB. jq reserves a 512 MiB stack per run (address
space, not memory).

**Tests.** `lib/src/shell/hardening.rs` has one test per way in: nesting at
the limit and 20,000 deep for every recursive shape, numbers at the edges,
expansion, slow steps, sizes. `lib/tests/shell_property.rs` generates
scripts from a seed (nesting, huge numbers, heavy patterns, values that grow
at run time) and starts with the scripts found by hand; it runs in a plain
`cargo test` in a few seconds, and `SHELL_PROPERTY_CASES=6000
SHELL_PROPERTY_SEED=n` runs more. Both run in debug and with `--release`
(release has no overflow checks, which is where the brace range wrapped).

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
shared one), `$DRIVES` all of them, `$AGENT` the agent, `$PERSON` the person
who approved it. A drive the node's sync policy does not allow counts as not
editable (see "Honest rights" in `mcp-endpoint.md`). The typed tools stay;
`tools/list` ends with `sh`.

A script runs on a blocking thread with the shell's 64 MiB stack. Four run
at once on a node; a fifth waits up to 20 s and is then told the server is
busy. A connection (its issued agent) runs one script at a time: a second
call while one runs or waits is refused at once with "This connection is
still running a script", so one tenant holds one of the four places at
most. One deadline of 10 s covers the whole call, jq included. Scratch
files are kept per connection (512 KiB, 32 files, 30 minutes, 128
connections); since only one script of a connection runs, two never write
the same files.

### Tasks

`tasks`, `finish` and `reopen` (`verbs/tasks.rs`) run on `host::tasks`
(`host/tasks/list.rs`), the code behind My tasks: status per table, repeating
tasks, subtasks, the trash and both spellings of an agent are decided there,
once. They exist where the backend is a `Db` with the host layer: the `sh`
MCP tool and the Flutter app. The CLI (HTTP) and the browser (wasm32 has no
`host`) do not have them and do not list them in `help`.

- `--mine` is the person behind the connection, never the issued agent.
- Days are UTC: a server does not know the person's time zone.
- It is `finish`, not `done`: bash reserves `done` for the end of a loop.
- `finish` does not pause a running timer of the person.
- A goal that each person meets on their own is checked off for the person.

### Rows and people

`create --parent TABLE` without `--class` takes the table's row class, and
its `table-row-defaults`. A property that holds agents takes a name when
exactly one readable agent on the drive has it (`verbs/people.rs`); otherwise
the error lists the candidates.

### Names of classes

`verbs::resolve_class` is the one place a class name is looked up, for `sh`,
`query`, `create_resource` and `get_schema`; `find_schema` lists from the same
set (`verbs::classes_in`). Before, `find_schema` read the search index (the
drive stamp *or* the parents, over all shared drives) and `query` the
prop-value index (the drive stamp only, in `$DRIVE` only), so a class without
a `drive` property or in another drive was in one and not the other. Several
classes with one name give an error with each subject and its ontology or
table.

### Short refs

The listing verbs print `atomic:` and the first ten characters of a subject,
like a short git hash; `--full-ids` prints whole ones and `cat` always does.
`verbs/refs.rs` expands them (8 characters or more) in the arguments and the
stdin of a data command, after the shell did its own expansion, so a ref also
works from a variable, a pipe, `xargs` or jq, and in a value that is written:
a short ref is never stored. The typed tools expand their arguments the same
way.

- Not `#`: at the start of a word that begins a comment in bash, also in a
  script a model writes by hand from what `ls` printed. `atomic:` needs no
  quotes and looks like what it stands for. The `#` form of the assistant
  (below) keeps working in the browser and Flutter.
- It is a prefix lookup in the resource tree
  (`Db::subjects_with_prefix`), not a scan.
- Only resources the agent can read count. A ref to something it cannot read
  gives the same error as one that does not exist.

### Apps

The `sh` tool has one command of its own, `app`: building, checking and
debugging an app. `AppHost` puts it in front of the `ShellHost`, so it is not in
`atomic_lib::verbs` and not in the CLI, the browser or Flutter (it needs the
plugin runtime and the store of app agents). A script may be 256 KiB: hand
written apps are 13 to 29 KB and most bundled ones under 180 KB. A larger one
goes in parts through a scratch file (`cat >> view.js`), up to the 512 KiB of
the scratch files. See "Apps" in [`mcp-endpoint.md`](./mcp-endpoint.md).

## The shell in the browser

`ClientDb.sh(script, agent, sign, drive, drives)` (`wasm/src/shell.rs`) runs a
script on the browser's database, in the worker that owns it, so the page
stays responsive. Limits as the MCP tool: 10 s, a 64 KiB script, 512 KiB and
32 scratch files (kept per agent for the life of the worker). There is no
memory limit there (no counting allocator). `runShell(store, script, opts)`
in `browser/lib/src/shell.ts` is the call for apps; the assistant's tool `sh`
in `useAtomicTools.ts` uses it.

**Backend: `DbBackend` on the WASM `Db`, as a replica, and the store adopts
what it wrote.** What we found first:

- The JS store is the master. It signs at drain: the outbox holds dirty
  subjects and signs a commit when it sends it. Only a genesis and a destroy
  are kept signed. `ClientDb` is the store's cache.
- The web app's key is a non-extractable WebCrypto key
  (`SubtleCryptoProvider`), so the worker cannot be given the private key.

A Backend whose verbs call back into the JS store would have meant a second
implementation of every verb's reads (queries, search, history, rights) in
TypeScript, which is what this work is to remove. So the verbs run on the
`Db`, with three changes:

1. Signing. `agents::sign_as` signs with the private key when the agent has
   one. On wasm32 without one it asks a `KeyHolder` installed for the length
   of the call (`HeldKey::install`), and verifies the signature against the
   agent's public key. The holder is a JS function; the tab passes the
   `CryptoKey` to the worker (structured clone, still not extractable) and
   the worker calls `crypto.subtle.sign`.
2. Replica mode (`DbBackend::as_replica`). The browser's database holds
   classes and properties without their parents, so the rights check on a
   term fails there; terms are read without it. A commit is applied without
   the hub's ownership and causality checks, as the store's own writes to
   the cache are. Rights on the data are still checked for every read and
   write, as the signed-in agent.
3. The database is the truth for what a script wrote: when `sh` returns,
   the commits are applied and flushed. They go back to the tab, and `adopt`
   (`shell.ts`) takes them into the store in one loop:
   - a genesis goes in through `applyIncoming` and is queued verbatim
     (`outbox.setGenesisCommit`);
   - for an edit nothing is applied twice: `mergeFromLocalDatabase` brings
     the open copies up to date (as after a Cloud Vault pull), and the
     subject is queued like a save made offline (`outbox.markDirty` with a
     base version). The drain reads the stored snapshot and signs what the
     server does not have: from the open copy's last saved version, or the
     whole document when the app had not opened the resource;
   - on a drive no server hosts, every commit goes to the peers as it is
     (`publishPeerCommit`).

   `Resource.importAsLocalEdit` and the held branch are gone.

   **Signed again, not sent as it is.** The server does accept a script's
   edit commit unchanged: posted to `/commit` by hand it was applied, also
   when the database held an edit of the tab that was not sent yet (the
   script's delta starts at the newest signed change and carried it along).
   But the outbox signs at drain and keeps no signed commits except a
   genesis and a destroy (it dropped its list of signed commits earlier),
   so queueing edits verbatim needs a new signed-edit queue there: about 50
   lines and their tests, against none for the offline-save path, which is
   already durable and has the backoff and the "could not sync" state. The
   signer is the same agent either way.

Evidence: `browser/lib/tests/shell.integration.test.ts` (real WASM, real
server): a script creates and edits a resource, the store has it at once and
a second client reads it from the server; an edit made in the app is read by
the next script; an edit to an existing resource reaches the server without
anyone accepting it, a store started on the same database reads what the
server has, Undo brings the earlier state back on the server and a reconcile
afterwards does not bring the edit back; the same with the server
unreachable until after Undo; for a resource the app had not opened; and on
a drive no server hosts. `browser/e2e/tests/ai.spec.ts` shows it in the page,
Undo included.

What a script may not do in the browser, refused in the Gate with a line that
names the tool to use: any change of a grant (`read`, `write`, `append`) or of
where a drive hangs (`open_share_settings`). `call` is not offered. With
`write: false` every write is refused. `destroy` deletes nothing in the Gate
(`deletes_later`): the subjects come back as `deletes`, and the tab asks the
person once about all of them, with their names and what is in them, before it
moves them to the Trash (`deleteForAssistant.ts`). What the same chat made
needs no question. (`delete_resource` was gone after this: it said it asked and
did not, and refused everything that was not in the Trash or a drive.)

Moving a resource to another folder is allowed, although the folder it
lands in then decides who can read it. The agent may move things in the app,
and a script that could not would be no use for tidying up. So the promise
is worded as what the gate checks (grants, moving a drive), not as "who has
access" (`verbs::changes_sharing`, the tool descriptions and the refusal).

**Review is an undo after saving.** An edit of an existing resource by a
script is saved like a create. `runShell` calls `onEdit(before, undo)` once
per such resource: `before` is the resource as it was (a fork of the
document at what the script's first change builds on) and `undo` takes back
what the script changed, saved like any edit. The assistant's review takes
both (`AIChangesRuntime`): the floating "Review N edits" button and the
dialog are the same, the row says "Saved" and its buttons are Undo and Keep;
on the resource's page the bar shows Saved, Undo, Keep. Keep only ends the
review. A saved edit stays
in the review until one of the two is pressed. A second script that edits
the same resource adds its own undo; the button runs them newest first.

**Undo takes back the script's changes only** (`undo-span.ts`, the review's
must-fix: `revertTo` went back to the state before the script and took a
later edit of the person or of another device with it). The script's
commits to a resource are a span of the document's history, from what its
first change builds on to its last change. `undoSpanIn` writes the inverse
of that span (`diff(after, before)`), in two ways, because one way is not
right for every kind of value:

- Maps (the properties, a node's attributes): the earlier value is written
  as a change of now. A key whose value is no longer what the script left
  (set again later, or the list or text in it changed inside) is left out,
  so the later value stays. A property and its datatype tag go together.
  Written through a fork these changes would carry the script's place in
  time and lose against any later write of the key, also one that an
  earlier Undo made.
- Lists and text (an array property changed in place, a document's
  paragraphs and their text): the inverse is applied to a fork of the
  document at the script's last change, where its positions are right, and
  the fork's new changes are merged in like a collaborator's. Loro then
  places them among the later ones: what the script added goes, what it
  removed comes back where it was. An item the script added to a list stays
  when it was changed inside later (a paragraph the assistant added and the
  person typed in).

Loro's own tools did not fit: `revertTo` is the whole-document version of
this, `applyDiff` of the inverse on the current document uses positions
that later typing has moved, and the `UndoManager` only undoes changes made
through this document by this peer, while a script's arrive as an import
from the database. The History page and the `revert` verb go to a version,
which is what they are for.

Where it is not exact, all of it on the side of keeping:

- Characters typed later inside text the script added stay, without the
  script's text around them.
- "Changed later" compares values. A change of formatting alone does not
  keep a text or list that the script replaced as a whole, and a property
  set later to exactly what the script left is taken back with it.
- A change made on another device that this tab has not received when Undo
  is pressed merges as two concurrent changes do (for one property: one of
  the two wins, by Loro's order).
- Tree, counter and movable-list containers are not used by resources; the
  inverse for them goes through the fork unfiltered.

**`edit_document_resource` is saved the same way** (the recommended answer
to the open question; in commits of its own, so it can be reverted alone).
`runDocumentEdit` applies the edit through the editor as before, saves it,
and reports the resource as it was with an undo for the span of what it
wrote (`spanSince`, then the same `undoSpan`). The review is the one above:
Saved, Undo, Keep, with the changed text marked in the open document.
Collaborators and the person's other devices get the assistant's edit at
once, where before they got it when the person accepted it. While an edit
is in review the person can type on in the document and that is saved too
(typing during a held review was not saved until the decision).

What went with it: `aiReviewPersistHold.ts` (the patch on
`outbox.markDirty`), the listeners and the accept path for a held edit in
`AIChangesRuntime`, the check in `useLoroSync` that kept a held document's
typing from being sent, `savedChanges` in `AIChangesContext` (every edit in
review is saved now), `EditorEvents`' `disable`, and the strings Revert,
Accept Changes, Revert Changes and Confirm Changes. Nothing else used the
hold. The case the review asked a test for, a held document edit plus a
script's edit on the same resource, no longer exists: there is one review
model.

In the Flutter app the embedded page's document edit is saved at once as
well; its "N changes by AI" bar keeps Keep and Undo (`embed/aiReview.ts`
forwards to the same runtime) and the question on leaving the chat now says
the changes are saved and the undo goes with the page.

The tool is always offered. The desktop app's page has no local database by
default (`isClientDbEnabled`): there the script runs on the embedded node, see
below. On any other page without one (the Developer setting "Local database"
off) the tool waits for the database and then answers with the reason and where
the setting is, instead of a second set of tools for that case. On such a page
the assistant can still search (`semantic_search`) and use the table, form and
document tools, but not read or change single resources.

**The desktop app** (`helpers/nodeShell.ts`, the Tauri command `run_script`,
`host::shell::run_for_page`). The embedded node runs in the app's own process
and acts as the signed-in person since sign-in (`adopt_agent`), so it can sign
what a script writes. `runShell` calls a runner that the app registers
(`setShellRunner`) when there is no local database. It is the Flutter shell with
these differences:

- Only for the main window, and only when the node's agent is the one signed in
  on the page. The two sign in separately, and adopting can have failed.
- The node is the page's *server* here. A commit is stored and announced to the
  clients like one the page sends, and goes in no queue. The commits come back
  as in the WASM route; the page shows them, builds the review with its Undo,
  and sends nothing.
- Only in drives the page shows from this node. The node can hold an older
  copy of a drive that is on another server, and the page then reads that
  server. `isDriveOnThisComputer` (`managed/desktopDrive.ts`) answers for the
  open drive with the server the page reads it from, and for the others only
  when it is sure (the account was read, no other server is known). An open
  drive on another server is refused with a text that says why. The node itself
  refuses every read and write outside the drives it was given
  (`DbBackend::with_only_drives`): a script can name any subject.

Known limits: a drive on another server has no scripts in the desktop app unless
the local database is on. When the host of a drive is down, the app works on
the copy here until it is back, and so do scripts; the copy is merged when the
host answers (`mergeCopy`). Names of classes and properties in the output come
from the node, also for a class of a drive it was not given. A resource whose
`drive` stamp still names a drive it was moved out of is refused.

Running the script on the server there, through its MCP tool `sh`, was
looked at and not built. `/mcp` takes only a bearer token from its own OAuth
flow, and that token stands for an *issued agent* the person approved, with
its own grants; the server signs writes as that agent, never as the person.
The tab has no such token and the server holds no key of the person, so
"as the signed-in agent, with what the tab already has" does not exist. What
it would take: a route that takes the app's own signed request headers and runs
`mcp::sh` as that agent,
read-only (about 60 lines and a test in the server), a `runShell` path over
HTTP in `@tomic/lib` (about 40), and for writes either the key-holder
exchange over HTTP (the server sends what to sign, the tab signs) or
unsigned changes returned for the store to apply. The desktop app needs none of
it (above). It would still help a browser page with the local database off.

A script may use the short refs the assistant is given for resources
(`#` and the first eight or more characters of the subject). In bash that is
a comment, so `verbs::expand_refs` writes out the refs that name a stored
subject before the shell reads the script (browser and Flutter).

### Which typed tools went, and which stayed

Removed, with what a script writes instead:

| tool | in a script |
| --- | --- |
| `query` | `query --class … --where … --sort … --limit …`, `ls`, `search` |
| `get_atomic_resource` | `cat`, `cat --text` for a document as Markdown |
| `get_schema` | `cat <class>`, `query --class property --where …` |
| `edit_atomic_resource` | `set`, `remove` |
| `create_resource` | `create --class … --parent … key=value`, `create --json -` |
| `update_table_rows` | `create --json -` for many rows, `set` in a loop |
| Dart `semantic_search`, `get_atomic_resource` | the native `sh` |
| `describe_table` | `cat TABLE`, `cat` of its `table-views`, `cat` of the class's `requires` and `recommends` |
| `describe_dashboard` | `cat DASHBOARD`, `cat` of its `dashboard-blocks` |
| `describe_app` | `cat APP`, and `plugin-source` of its `entrypoint` |

The three `describe_*` tools went later, as the recommended answer to an open
question, in a commit of their own. The recipes are in the system prompt
(`atomic-agent.md`, Reading), the tables skill and the descriptions of the
tools that said "describe first" (`configure_view`, `create_dashboard`,
`configure_block`, `update_app`). Each recipe is run in a test against real
data. What a model loses: `describe_table` and `describe_dashboard` named
columns and views where the stored view or block holds the property's
subject, so the model matches ids to names itself from the column list
(`configure_view` and `configure_block` still answer with names).
`describeTable`, `describeDashboard` and `describeApp` stay: the first two
are what those tools answer with, the third is used by `catalog-app.ts`.

`describe_form` stays. It is not a read: it works out which question types
fit a column, which options a type takes, the choices from the class's
constraints, whether a question is required by the class, and the form's
JSON Schema, and the form docs name it as the contract for that
(`FormBuilder/AGENTS.md`, `planning/class-constraints-and-forms.md`). A
`cat` of the form, its pages and fields gives none of these.

The four reasons the tools were kept before, checked one by one:

1. *Flutter runs the TypeScript tools in an embedded page.* Solved for the
   data tools: the app runs `sh` natively and the page leaves the name to it
   (`EMBED_TOOL_DENYLIST`). The page (`AiToolsHost`, `WebToolBridge`) stays:
   it still gives the app the table, form, dashboard, document and web search
   tools and the system prompt. `tool_step.dart` keeps the labels of the
   removed tools for chats from before.
2. *Pages without a local database.* The desktop app runs `sh` on its own node
   (see above). Elsewhere: no fallback tools; `sh` says why it cannot run.
3. *What the typed tools took that the verbs did not.*
   - Tag names: taught to the verbs. `set`, `create --json` and
     `query --where` take a tag's name where the property allows only
     certain resources (`verbs/write.rs` `by_name`); an unknown name is an
     error that lists the allowed ones. Output still shows the subject.
   - Compact JSON-AD: not needed. The verbs read and write shortnames
     already (`cat`, `create --json -`).
   - `_documentContent`: `cat --text` gives a document as Markdown. The
     context attached to a question is unchanged.
   - `_view`: nothing taught. `cat` of the table's views and `ls` /
     `query --parent` cover it.
   - Semantic search: not covered. It is the server's vector index;
     `search` is full text. `semantic_search` stays.
   - Short refs: taught (`expand_refs`).
4. *Sharing is refused in scripts*; `open_share_settings` stays. `destroy` asks
   the person first, see above.

Kept, and why: `semantic_search` (vector index); `find_schema` and
`ensure_ontology` (the first searches atomicdata.dev and the drive for
classes, the second makes classes and properties from a JSON Schema); `read_file_resource` (file contents, which the verbs do not read);
`edit_document_resource` (the rich-text editor's Loro document);
`open_share_settings`, `favorite_resource`,
`show_history`, `navigate_to_resource`, `change_theme` (the UI); the table
tools (`create_table`, `add_table_columns`,
`configure_view`, the templates, `import_csv_to_table`), the form,
dashboard, website and app tools, plugins, integrations and skills: they
build several resources with a layout the UI expects, or open something.

The count, against `origin/develop`, for `browser packages flutter`: not a
net removal: +3193 / -1236, of which tests, translation catalogs, the
generated bridge code and its lock file are the larger part (without them
+1176 / -877: `browser` +948 / -757, `packages` and `flutter` +228 / -120).
The six tools and `updateTableRows.ts` took about 600 lines out of
`browser/`; the shell's own TypeScript (`shell.ts`, the signer, their tests,
the review's saved state and the catalog entries) and the bridge (generated
code and the lock file for the `jaq` crates) add more than that. Of the
later steps, the undo of only the script's changes added about 250 lines net
(`undo-span.ts`), saving document edits at once removed 170 net (the held
review), and the three `describe_*` tools removed 23 net (their recipes
take most of what the tools took).

What could still go, each of which needs a decision
because it changes what the assistant can do: `find_schema`
(`query --class class`), `add_table_columns`, and the `@tomic/lib` helpers
`readResourceCompact`, `queryResources`, `createResourceFromCompact` and
`setResourceProperty` (`assistant-tools.ts`), which are public exports and
used by `docs/skills/atomic-drive`.

The TypeScript `shellToolDescription` still repeats what
`verbs::tool_description` says in Rust (a test keeps the command lines
equal). Reading it from the database was weighed and left: the text is
needed when the tools are built, before the worker is up and on pages that
have no database, so it would become asynchronous with a fallback text, and
the WASM export, the worker call and the hook's state come to about as many
lines as the 30 it removes.

Not shown yet: that a real model does as well with `sh` as with the typed
tools in the app. The bench (`sh` variant) is the evidence so far.

### Open ends in the browser

- A script reads the local database: an edit in the app that is not yet
  written to it is not seen. The assistant's tool does not flush first.
- The worker is busy for the length of a script (10 s at most); other reads
  and saves wait. Known limit; `MAX_MILLIS` is not to be raised.
- A resource the app had not opened is sent whole after a script edited it
  (the store has no last saved version for it), not as a delta.
- If the tab is closed between the script's flush and the outbox row, the
  edit is in the database without a queue entry. The next drive reconcile
  sends it (as it does for anything the database holds beyond the server).
  Not tested.
- The review of a saved edit lives in memory: after a reload the edit is
  there and on the server, and the Undo button is gone (`log` and `revert`,
  or History, still take it back).
- Follower tabs send the `CryptoKey` over the BroadcastChannel to the leader
  tab. Not tested, and neither is Tauri/WKWebView.

Closed: a held edit that was already in the database (review is now an undo
after saving, for document edits too); Undo taking later edits with it;
unhosted drives (tested).

## The shell in Flutter

**How the app's chat got its tools before.** `HostedAi.run`
(`packages/atomic_chat/lib/src/hosted_ai.dart`) runs the tool loop in Dart
and takes tools from two places:

- Two tools written in Dart (`ai_tools.dart`, `assistantTools`):
  `semantic_search` (the bridge's full-text `search` plus `resourceText` for
  the first hits) and `get_atomic_resource` (`resourceText`). Read only.
- The web app's tools, through `WebToolBridge` (`web_tool_bridge.dart`). On a
  phone or tablet `ChatScreen.defaultToolBridge` makes a `WebViewToolBridge`:
  a hidden web view of the embedded page, `embed.html?ai=1&drive=...`. That
  page mounts `AiToolsHost` (`browser/data-browser/src/embed/`), which builds
  the web chat's tools with `useAtomicMCPTools`, the skill tools, the agent's
  MCP tools (web search) and `run_code`, and registers them
  (`embed/aiTools.ts`). The app asks over `window.atomicEmbed.aiCall` for the
  tool list (`{name, description, parameters}`), the system prompt
  (`atomic-agent.md`, filled in) and each tool run; the page's store reads
  and writes this device's store through `AssistantApi.embedCall`
  (`NativeClientDb`, the bridge's `embed_call`), and signs through it. Edits
  were held in the page for review (`embed/aiReview.ts`, the "N changes by
  AI" bar); now they are saved and the bar offers the undo. `EMBED_TOOL_DENYLIST` drops the tools that need the web app's own
  screen.
- `_mergeTools` puts the page's tools first and adds a Dart tool only when
  the page has none of that name. So on a phone the two Dart tools were the
  fallback for the 30 s before the page is up, and the only tools on desktop
  and in tests. Which names the packages know: `tool_step.dart` (labels and
  icons per tool name, for the step rows), `hosted_ai.dart`
  (`web_search_exa`), `flutter/lib/assistant/fake_ai.dart`
  (`semantic_search`).

**Now.** The data tool is `sh`, run natively:

- `atomic_lib::host::shell` (feature `shell`) runs one script on the device's
  store as its agent, on a thread of its own with the shell's stack (the
  caller's thread is never held), within the limits of the MCP tool (10 s, a
  64 KiB script, 16,000 bytes of output, 512 KiB of scratch files), one
  script at a time. The device holds the key, so there is no key holder:
  `DbBackend::with_signer(the node's agent)`, as a replica.
- A commit a script made is a local write like any other of the app:
  queued in the same database write as the commit, then the host's
  `LocalWritePusher` (the WebSocket session, live peers), and the store's change events, which `StoreChanges`
  already hands to the open screens.
- Rights. A device's store treats its own agent as root (it holds only what
  was synced to that agent; the hub checks every commit it is sent). For a
  script that would let an edit the hub refuses sit on the device as if it
  were saved, so the gate checks the write against the grants in the data
  (`check_write` on a `LocalStore`, which has no agent of its own) before the
  commit is applied. Reads are the store's, as for the app itself.
- `destroy` and any change to who has access are refused. (In a desktop app's
  page `destroy` works as in the browser.)
- The bridge: `run_shell(script, drive, drives, write)` and
  `shell_tool_description(write)` in `api/assistant.rs`; Dart:
  `AssistantApi.runShell` / `shellToolDescription`, and `assistantTools` is
  now the one tool `sh` (`ai_tools.dart`). `_mergeTools` adds it next to the
  page's tools.
- As in the web app, an edit by a script is saved at once. The app has no
  Undo button for it yet (the review bar lists the edits the embedded page
  made); `log` and `revert` undo one.
- The embedded page has `sh` on its deny list, so the model gets the native
  one. Not tested on a device: whether the page's store, which caches what it
  read through `embedCall`, shows a script's write without a reload, and a
  document edit of the page saved at once and undone from the app's bar.

Tests: `atomic_lib::host::shell::tests` (writes as the agent, change event,
outbox, pusher; write rights; delete, sharing and read-only refused; script
size, output cap, one at a time), the bridge's
`a_script_of_the_assistant_writes_as_the_agent_and_is_queued_for_sync`, and
`packages/atomic_chat/test/tool_use_test.dart` (the tool loop with `sh`).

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

## Commands and the bench

Every command is a way in, so each needs a reason. The three bash bench
runs (`bash.json` of round one, Sonnet 5.5 and Opus 5.5 of 8 December)
hold 1372 scripts. Uses per command, counted at command position:

| command | uses | | command | uses |
| --- | --- | --- | --- | --- |
| `jq` | 717 | | `tr` | 41 |
| `head` | 336 | | `base64` | 39 |
| `sort` | 173 | | `cut` | 37 |
| `grep` | 132 | | `ls` (files) | 25 |
| `for` | 123 | | `tee` | 18 |
| `wc` | 118 | | here-document | 18 |
| `uniq` | 115 | | `which` | 12 |
| `echo` | 103 | | `sed` | 10 |
| `> file` | 94 | | `date` | 9 |
| `2>` | 94 | | `printf` | 8 |
| `tail` | 82 | | `if` | 7 |
| `cat` | 54 | | functions | 7 |
| `xargs` | 48 | | `local` | 3 |
| `cd` | 42 | | `sleep` | 3 |
| `while` (mostly `while read`) | 41 | | `case` | 3 |
| | | | `mkdir`, `rm`, `exit`, `[`, `declare` | 1 each |

Kept without a use in the runs, because they are the grammar of a loop or
a condition and a few lines each: `true`, `false`, `:`, `test`, `[[ ]]`,
`$((...))`, `set`, `export`, `unset`, `shift`, `return`, `break`,
`continue`, `help`. `rm` stays because the scratch space is small and kept
between calls.

Dropped, no use in any run: `seq`, `tac`, `rev`, `nl`, `paste`,
`sha256sum`, `basename`, `dirname`, `let`, `touch`, `pwd`, `env`,
`printenv`, `type`, `hash`, `typeset`, `readonly`, and the accepted no-ops
`wait`, `trap`, `ulimit`, `umask`, `shopt`, `chmod`, `sync`. Dropped
because they also run their arguments as a script or a command, a second
way into the parser or the dispatch: `eval`, `source`, `sh -c`, `command`,
`builtin`, `exec`, `time`, `nohup`, `timeout`.

## What the shell does not have

Seen in the bash transcripts, or likely from a model, and not there. Each
fails with "command not found" (127) or a syntax error (2) that names it,
so a model can route around it:

- other programs: `awk` (11 uses), `perl` (23), `python3` (21), `od` (19),
  `strings` (18), `diff` (9), `node` (7), `curl` (3), `bc` (2), `wget`,
  `md5sum`, `find`. Most of these were one model taking a Loro snapshot
  apart by hand before `cat --text` and `log` showed what it wanted;
- arrays (`a=(1 2)`, `${a[@]}`, `${BASH_REMATCH[1]}`, `read -a`), `select`,
  `coproc`, background jobs (`&`, `wait`), indirect expansion (`${!name}`);
- `sed` beyond `s`, `d`, `p`, `q` and line or pattern addresses; time zones
  in `date` (UTC only);
- jq `def`, modules and `import`, `input_filename`, `$__loc__`, `tostream` and
  `fromstream`, `leaf_paths`; whole numbers past 1024 bits;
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
- One jq native on one 16 MiB value (`sort`, `tojson`, `@html`) cannot be
  interrupted and holds several times the value while it runs (134 MiB
  measured). A smaller `MAX_WEIGHT` would lower both.
- The memory limit needs the counting allocator. A program that embeds the
  shell without it (the CLI, the browser, the desktop app) has the
  per-value limits only; there a jq program can still hold gigabytes.
  Those run one person's own scripts, not a tenant's.
- On wasm32 jq runs on the caller's stack (no thread with a large stack) and
  the shell's depth limit is 40. The jq program limit of 16 KiB is not
  lowered there: a long operator chain was not tried on a browser stack.
- The parser copies the rest of the script at each `${...}` level (as
  characters, four bytes each), so a script nested to the limit holds up to
  200 x 4 x its size for a moment: about 50 MiB for the 64 KiB the `sh`
  tool takes, 228 MiB measured for 120 KB.
- The server runs a script on a blocking thread until its budget ends; a
  client that disconnects does not cancel it.
- The store answers a query in one piece. A script gets 2,000 rows a call
  at most, but the query behind it is not interrupted, and a `call` into
  an app's export runs under the plugin runtime's own limits, not the
  script's deadline.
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

- `ls -l` counts `items` up to 500 and then says `500+`; the CLI leaves the
  count out, as each one would be a request.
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
