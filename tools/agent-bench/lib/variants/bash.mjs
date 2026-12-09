// Variant B: one `bash` tool. Each command runs with `bash -c` in a fresh,
// empty working directory for the task, with a stripped environment: PATH has
// a directory holding atomic-cli plus coreutils and jq, and HOME is a temp
// dir whose ~/.config/atomic/config.toml signs in as the actor.
//
// Two places to run the commands (`sandbox`, env ATOMIC_BENCH_SANDBOX):
// - `none` (default): `bash -c` on the host as the harness user. NOT a
//   sandbox: a command can read anything that user can. For local work.
// - `docker`: one long-lived container per task (./sandbox.mjs), commands go
//   in with `docker exec`. What it can reach is in the README. CI uses this.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TODAY } from '../data.mjs';
import { truncate } from '../truncate.mjs';
import { sandboxConfig, startSandbox, CONTAINER_WORK, CONTAINER_HOME } from './sandbox.mjs';

export const BASH_CAP = 8_000;
export const BASH_TIMEOUT_MS = 30_000;

export const BASH_TOOL = {
  name: 'bash',
  description: 'Run a bash command. Every call starts a new shell in the same working directory. Returns stdout and stderr, and the exit code.',
  input_schema: { type: 'object', properties: { command: { type: 'string', description: 'The command to run.' } }, required: ['command'] },
};

/** Runs one command; resolves to { output, exitCode, timedOut }. */
export function runBash(command, { cwd, env, timeoutMs = BASH_TIMEOUT_MS }) {
  return runArgv(['bash', '-c', command], { cwd, env, timeoutMs });
}

/**
 * Runs argv[0] with the rest as arguments, killing its process group after
 * `timeoutMs`. `isTimeout(code, ms)` can claim a timeout the child reported
 * itself (the sandbox's in-container `timeout`).
 */
export function runArgv(argv, { cwd, env, timeoutMs = BASH_TIMEOUT_MS, isTimeout = () => false }) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    child.stdout.on('data', d => (output += d));
    child.stderr.on('data', d => (output += d));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      if (!timedOut && isTimeout(code, Date.now() - started)) timedOut = true;
      resolve({ output, exitCode: timedOut ? 124 : code ?? 1, timedOut });
    });
    child.on('error', e => {
      clearTimeout(timer);
      resolve({ output: `${output}${e.message}`, exitCode: 127, timedOut: false });
    });
  });
}

/** What the model sees for one command. */
export function formatResult({ output, exitCode, timedOut }, cap = BASH_CAP) {
  const note = timedOut ? `\n[timed out after ${BASH_TIMEOUT_MS / 1000} s]` : '';
  return `${truncate(output, cap)}${note}\n[exit code: ${exitCode}]`;
}

/**
 * The bash variant's system prompt: the drive, the date and a short overview
 * of atomic-cli. Without the overview every run of the first live round spent
 * its first turn on `atomic-cli --help`. A model reads it: never translated.
 */
export function systemPrompt(ctx) {
  return `You have a bash shell with atomic-cli, the command line tool for an Atomic Data workspace, plus coreutils and jq. The workspace drive is ${ctx.drives.main}. Today is ${TODAY}.

atomic-cli commands. They work in that drive unless you pass another subject:
  ls [SUBJECT]                            what is in the drive or a folder
  search WORDS [--parent SUBJECT]         full-text search in names, descriptions and document text
  query --class CLASS [--where prop=value] [--sort prop] [--limit N]   resources of a class
  cat SUBJECT...                          whole resources; cat --text SUBJECT prints a document's body
  set SUBJECT prop=value...               change properties (remove SUBJECT prop... drops them)
  create --class CLASS [--parent SUBJECT] prop=value...   new resources (--json - reads NDJSON)
  destroy SUBJECT...                      delete resources
  share SUBJECT --read AGENT | --write AGENT | --revoke AGENT | --public   rights
  log SUBJECT                             versions, newest first, each with what it changed ({from, to} per property)
  cat --at VERSION SUBJECT                the resource at a version; revert SUBJECT VERSION makes it current again
  call INTERFACE FUNCTION, call --list    an app's exports
In a pipe every command prints one JSON object per line, keyed by property shortname, for jq. Errors go to stderr with a non-zero exit code. \`atomic-cli <command> --help\` shows a command's options and examples.

When you are done, answer briefly.`;
}

export const bashVariant = {
  name: 'bash',
  actor: 'bash',

  async prepare(ctx, { cli, files = {}, cap = BASH_CAP, sandbox = process.env.ATOMIC_BENCH_SANDBOX || 'none' } = {}) {
    if (!cli) throw new Error('The bash variant needs the path to atomic-cli (--cli)');
    if (!['none', 'docker'].includes(sandbox)) throw new Error(`Unknown sandbox "${sandbox}"; use none or docker`);
    const docker = sandbox === 'docker';
    const root = await mkdtemp(path.join(tmpdir(), 'agent-bench-'));
    const work = path.join(root, 'work');
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    await mkdir(work);
    await mkdir(path.join(home, '.config/atomic'), { recursive: true });
    await mkdir(bin);
    await symlink(path.resolve(cli), path.join(bin, 'atomic-cli'));
    const configFile = path.join(home, '.config/atomic/config.toml');
    await writeFile(
      configFile,
      `[shared]\nagent_secret = "${ctx.actor.identity.secret}"\ninitialDrive = "${ctx.drives.main}"\n\n[client]\nserver_url = "${ctx.server}"\n`,
      { mode: 0o600 },
    );
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(work, name), content);

    let box;
    let run;
    if (docker) {
      const config = sandboxConfig();
      // A harness running as root hands the container a fixed unprivileged
      // uid, which then needs these to be writable. `root` itself stays 0700.
      if (config.user.startsWith('10001')) {
        for (const d of [work, home, path.join(home, '.config'), path.join(home, '.config/atomic')]) await chmod(d, 0o777);
        await chmod(configFile, 0o644);
        for (const name of Object.keys(files)) await chmod(path.join(work, name), 0o666);
      }
      try {
        box = await startSandbox({ ...config, work, home, cli: path.resolve(cli) });
      } catch (e) {
        await rm(root, { recursive: true, force: true });
        throw e;
      }
      run = command => box.exec(command);
    } else {
      // Only what a shell needs. No API keys, no grader token, no harness paths.
      const env = { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, HOME: home, LANG: 'C.UTF-8', TERM: 'dumb' };
      run = command => runBash(command, { cwd: work, env });
    }

    let help = '';
    try {
      if (docker) {
        const r = await run('atomic-cli --help');
        // The CLI is the host's build, mounted into the image: if the image's
        // glibc is older than the one it was built against, say so now
        // instead of failing every task.
        if (r.exitCode !== 0) throw new Error(`atomic-cli does not run in the sandbox image (exit ${r.exitCode}): ${r.output.slice(0, 500)}`);
        help = r.output;
      } else {
        help = execFileSync(cli, ['--help'], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' });
      }
    } catch (e) {
      if (docker) {
        await box.close();
        await rm(root, { recursive: true, force: true });
        throw e;
      }
    }
    const has = cmd => new RegExp(`^\\s+${cmd}\\s`, 'm').test(help);

    return {
      system: systemPrompt(ctx),
      tools: [BASH_TOOL],
      capabilities: new Set([
        ...(has('log') && has('revert') ? ['history'] : []),
        ...(has('call') ? ['exports'] : []),
      ]),
      workdir: docker ? CONTAINER_WORK : work,
      homedir: docker ? CONTAINER_HOME : home,
      sandbox,
      async execute(call) {
        const command = call.input?.command;
        if (typeof command !== 'string') return { output: 'Error: give a `command` string', isError: true };
        const result = await run(command);
        return { output: formatResult(result, cap), isError: result.exitCode !== 0 };
      },
      async close() {
        await box?.close();
        await rm(root, { recursive: true, force: true }).catch(() => {});
      },
    };
  },
};
