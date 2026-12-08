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
- [ ] Set up the federation rule and the four repository variables (see the
      agent-bench README, "Running in CI"), then a first dispatch with one
      task to prove the exchange.
- [ ] Live runs of both variants, three runs each on two models; read failed
      transcripts, fix one thing, rerun.
- [ ] Criterion bench for an export call (`call_export`); reuse instances if
      the overhead is above 1 ms.
- [ ] If bash wins: exports as resources with classes as signatures
      (`host-abi.md` step 5), QuickJS modules may export, the shell moves into
      `atomic_lib`, the assistant, MCP and Flutter get one `sh` tool and the
      three duplicated tool sets go.
- [ ] If not: keep the typed tools; exports as resources so the assistant and
      Cmd+K can call app functions.

## Known gaps

- The CI numbers come from the sandbox image's tool set (no python or curl),
  and every bash call pays a `docker exec` round trip in the latency columns.

- CLI startup is 55 to 275 ms per call, mostly loading built-in ontologies
  that reading a resource needs. Lazy loading needs a store change in the lib.
- An app with exports cannot be installed over HTTP (`/plugin-release-package`
  loads every package as a server module), so the three `apps` tasks skip.
- MCP has no history tools, so the four `history` tasks skip for `mcp`.
- `log` shows a signer only where the server kept the attribution.
- Readable paths (`/drive/folder/name`) are still strategy
  (`main-drive-and-paths.md`); commands take subjects.
