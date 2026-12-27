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

| Variable        | Default                  |                                                |
| --------------- | ------------------------ | ---------------------------------------------- |
| `MODEL`         | none, required           | `fake` tries this suite itself, without Ollama |
| `SET`           | both                     | `1` or `2`: one set of cases, see below        |
| `CASES`         | all of the set           | some of them: `CASES=tafels,schaken`           |
| `MINUTES`       | `10`                     | for each message, so twice with a follow-up    |
| `TOTAL_MINUTES` | no limit                 | for the whole run, see below                   |
| `STOP_FILE`     | none                     | no case starts while this file is there        |
| `CHROME`        | downloads Chromium       | path of an installed Chrome or Chromium to use |
| `THINK`         | what the app asks for    | `1` makes the model think, `0` stops it        |
| `KEEP`          | nothing is kept          | `1` keeps the drives, see below                |
| `OUT`           | `.e2e-runs/live-<time>`  | where the results go                           |
| `OLLAMA`        | `http://127.0.0.1:11434` |                                                |

`cases.ts` has two sets. The first is the one the assistant was improved on, so
run the second as well: a change that only helps the first says little. A case
with a `table` starts in a drive that already has that table. The summary says
how many of its rows the app shows, and whether they were copied to a table of
the app instead. It also presses the buttons of that app, says yes when Atomic
asks whether the app may change the table, and tells whether a row did change.

With `KEEP=1` you can use the apps yourself afterwards. The run ends with the
command: `sh <OUT>/open.sh planten` starts the server of that run and a browser
with the profile of that case. The server stops when you close the browser.
Without the model running, everything but the assistant works. It keeps
about 700 MB in `OUT` (`server/` and a `profile/` per case); delete the folder
when you are done.

`TOTAL_MINUTES` counts from the command on, so building is part of it. After
that no case starts and a running one is cut off. What it made is still opened
and written down, which takes a minute or so. To stop earlier, `touch` the
`STOP_FILE`: the case that is running goes on to its end.

`ATOMIC_E2E_CARGO_PROFILE=dev` builds the server faster when a debug build of it
is already there.

The run ends with `summary.md` for all cases, short enough to paste. It is
written after each case. It also says which commit this was, whether the model
thought, and which cases were skipped and why. A folder per case has
`log.jsonl`, every request and answer (`turn-*`), screenshots, `drive.txt` and
the code of the app (`app-*.js`).

When there is no app, it says so, with what was made instead, or that the drive
could not be read.

A case ends when the model is done, breaks off or runs out of time, when the
page crashes or freezes, or when a prompt is longer than the context of the
model: Ollama then drops the start of it, so what follows says nothing. After a
freeze the app is not opened, but its code is in `turn-*`. The next case starts
in any case.
