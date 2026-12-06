// Variant B: one `bash` tool. Each command runs with `bash -c` in a fresh,
// empty working directory for the task, with a stripped environment: PATH has
// a directory holding atomic-cli plus the system's coreutils and jq, and HOME
// is a temp dir whose ~/.config/atomic/config.toml signs in as the actor.
//
// This is NOT a sandbox. The command can read anything the harness user can.
// Real runs belong in a throwaway container; see README.

import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TODAY } from '../data.mjs';
import { truncate } from '../truncate.mjs';

export const BASH_CAP = 8_000;
export const BASH_TIMEOUT_MS = 30_000;

export const BASH_TOOL = {
  name: 'bash',
  description: 'Run a bash command. Every call starts a new shell in the same working directory. Returns stdout and stderr, and the exit code.',
  input_schema: { type: 'object', properties: { command: { type: 'string', description: 'The command to run.' } }, required: ['command'] },
};

/** Runs one command; resolves to { output, exitCode, timedOut }. */
export function runBash(command, { cwd, env, timeoutMs = BASH_TIMEOUT_MS }) {
  return new Promise(resolve => {
    const child = spawn('bash', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
      resolve({ output, exitCode: timedOut ? 124 : code ?? 1, timedOut });
    });
  });
}

/** What the model sees for one command. */
export function formatResult({ output, exitCode, timedOut }, cap = BASH_CAP) {
  const note = timedOut ? `\n[timed out after ${BASH_TIMEOUT_MS / 1000} s]` : '';
  return `${truncate(output, cap)}${note}\n[exit code: ${exitCode}]`;
}

export const bashVariant = {
  name: 'bash',
  actor: 'bash',

  async prepare(ctx, { cli, files = {}, cap = BASH_CAP } = {}) {
    if (!cli) throw new Error('The bash variant needs the path to atomic-cli (--cli)');
    const root = await mkdtemp(path.join(tmpdir(), 'agent-bench-'));
    const work = path.join(root, 'work');
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    await mkdir(work);
    await mkdir(path.join(home, '.config/atomic'), { recursive: true });
    await mkdir(bin);
    await symlink(path.resolve(cli), path.join(bin, 'atomic-cli'));
    await writeFile(
      path.join(home, '.config/atomic/config.toml'),
      `[shared]\nagent_secret = "${ctx.actor.identity.secret}"\ninitialDrive = "${ctx.drives.main}"\n\n[client]\nserver_url = "${ctx.server}"\n`,
      { mode: 0o600 },
    );
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(work, name), content);

    // Only what a shell needs. No API keys, no grader token, no harness paths.
    const env = { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, HOME: home, LANG: 'C.UTF-8', TERM: 'dumb' };

    let help = '';
    try {
      help = execFileSync(cli, ['--help'], { env, encoding: 'utf8' });
    } catch {}
    const has = cmd => new RegExp(`^\\s+${cmd}\\s`, 'm').test(help);

    return {
      system: `You have a bash shell. \`atomic-cli --help\` describes the data tool. The workspace drive is ${ctx.drives.main}. Today is ${TODAY}. When you are done, answer briefly.`,
      tools: [BASH_TOOL],
      capabilities: new Set([
        ...(has('log') && has('revert') ? ['history'] : []),
        ...(has('call') ? ['exports'] : []),
      ]),
      workdir: work,
      async execute(call) {
        const command = call.input?.command;
        if (typeof command !== 'string') return { output: 'Error: give a `command` string', isError: true };
        const result = await runBash(command, { cwd: work, env });
        return { output: formatResult(result, cap), isError: result.exitCode !== 0 };
      },
      async close() {
        await rm(root, { recursive: true, force: true });
      },
    };
  },
};
