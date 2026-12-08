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
- [ ] Criterion bench for an export call (`call_export`); reuse instances if
      the overhead is above 1 ms.
- [ ] If bash wins: exports as resources with classes as signatures
      (`host-abi.md` step 5), QuickJS modules may export, the shell moves into
      `atomic_lib`, the assistant, MCP and Flutter get one `sh` tool and the
      three duplicated tool sets go.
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

## Known gaps

- The CI numbers come from the sandbox image's tool set (no python or curl),
  and every bash call pays a `docker exec` round trip in the latency columns.

- CLI startup is 55 to 275 ms per call, mostly loading built-in ontologies
  that reading a resource needs. Lazy loading needs a store change in the lib.
- An app with exports cannot be installed over HTTP (`/plugin-release-package`
  loads every package as a server module), so the three `apps` tasks skip.
- MCP has no history tools, so the four `history` tasks skip for `mcp`.
- `log` shows a signer only where the server kept the attribution.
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
