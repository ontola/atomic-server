# A real model builds apps

Lets a model in Ollama build a list of small apps with the assistant, one after
the other, and records what it does. Use it to compare a change to the
assistant's tools or instructions with how it went before. It is no part of
`test-e2e` or CI, and its result is something to read, not a pass or a fail.

From `browser/`, with Ollama running:

```sh
MODEL=qwen4:35b-a3b pnpm test-live-ai
```

It installs and builds as `pnpm test-e2e:local` does (see `../README.md`), and
starts a server and a browser of its own. After that nothing has to be built
again: add `--skip-build`, unless the code changed. Each case gets a new drive
that no server hosts.

| Variable  | Default                  |                                                |
| --------- | ------------------------ | ---------------------------------------------- |
| `MODEL`   | none, required           | `fake` tries this suite itself, without Ollama |
| `CASES`   | all of `cases.ts`        | some of them: `CASES=tafels,schaken`           |
| `MINUTES` | `10`                     | for each message, so twice with a follow-up    |
| `THINK`   | off                      | `1` lets the model think                       |
| `OUT`     | `.e2e-runs/live-<time>`  | where the results go                           |
| `OLLAMA`  | `http://127.0.0.1:11434` |                                                |

`ATOMIC_E2E_CARGO_PROFILE=dev` builds the server faster when a debug build of it
is already there.

The run ends with `summary.md` for all cases, short enough to paste. It is
written after each case. A folder per case has `log.jsonl`, every request and
answer (`turn-*`), screenshots, `drive.txt` and the code of the app (`app-*.js`).

A case ends when the model is done, breaks off or runs out of time, when the
page crashes, or when a prompt is longer than the context of the model: Ollama
then drops the start of it, so what follows says nothing. The next case starts
in any case.
