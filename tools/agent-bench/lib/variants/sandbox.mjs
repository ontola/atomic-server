// The bash variant's Docker sandbox: one long-lived container per task run,
// commands go in with `docker exec`. See the README's isolation section for
// what it can and cannot reach. The image and the network are made by
// ../../sandbox/setup.sh; this file only starts, uses and removes containers.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { BASH_TIMEOUT_MS, runArgv } from './bash.mjs';

const execFileP = promisify(execFile);

export const CONTAINER_WORK = '/work';
export const CONTAINER_HOME = '/home/bench';
export const CONTAINER_CLI = '/opt/atomic/bin/atomic-cli';
export const DEFAULT_IMAGE = 'agent-bench-sandbox';
export const DEFAULT_NETWORK = 'agent-bench';
// Seconds the in-container `timeout` waits after TERM before it sends KILL.
const KILL_GRACE_S = 2;

/** Settings from the environment, with defaults. */
export function sandboxConfig(env = process.env) {
  const uid = process.getuid?.() ?? 10001;
  const gid = process.getgid?.() ?? 10001;
  return {
    image: env.ATOMIC_BENCH_SANDBOX_IMAGE || DEFAULT_IMAGE,
    network: env.ATOMIC_BENCH_SANDBOX_NETWORK || DEFAULT_NETWORK,
    // The harness's own uid, so it can clean up what the container wrote;
    // never root: a harness running as root gets the image's `bench` user.
    user: uid === 0 ? '10001:10001' : `${uid}:${gid}`,
    memory: env.ATOMIC_BENCH_SANDBOX_MEMORY || '1g',
    pids: Number(env.ATOMIC_BENCH_SANDBOX_PIDS || 256),
    cpus: env.ATOMIC_BENCH_SANDBOX_CPUS || '2',
  };
}

/** `docker run` argv for a task's container. Pure, so it is unit-tested. */
export function dockerRunArgs({ name, image, network, user, work, home, cli, memory = '1g', pids = 256, cpus = '2' }) {
  return [
    'run', '--detach', '--rm',
    '--name', name,
    '--label', 'agent-bench=1',
    '--hostname', 'sandbox',
    // Reaps the orphans a timed-out command leaves, so they do not pile up
    // against the pids limit.
    '--init',
    // Only the bench network: an --internal bridge with no route out. The
    // workflow also firewalls the host side to the server's port.
    '--network', network,
    '--user', user,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--memory', memory, '--memory-swap', memory,
    '--pids-limit', String(pids),
    '--cpus', String(cpus),
    '--ipc', 'none',
    '--env', `HOME=${CONTAINER_HOME}`,
    '--env', `PATH=/opt/atomic/bin:/usr/local/bin:/usr/bin:/bin`,
    '--env', 'LANG=C.UTF-8',
    '--env', 'TERM=dumb',
    '--workdir', CONTAINER_WORK,
    '--mount', `type=bind,source=${work},target=${CONTAINER_WORK}`,
    '--mount', `type=bind,source=${home},target=${CONTAINER_HOME}`,
    '--mount', `type=bind,source=${cli},target=${CONTAINER_CLI},readonly`,
    image,
    'sleep', 'infinity',
  ];
}

/**
 * `docker exec` argv for one command. The in-container `timeout` kills the
 * command's whole process group (a `docker exec` client killed on the host
 * would leave it running).
 */
export function dockerExecArgs(name, command, timeoutMs = BASH_TIMEOUT_MS) {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ['exec', '--workdir', CONTAINER_WORK, name, 'timeout', '--kill-after', `${KILL_GRACE_S}`, `${secs}`, 'bash', '-c', command];
}

// The docker client gets the harness's PATH and Docker settings, nothing
// else; `docker exec` passes none of it into the container anyway.
function dockerClientEnv() {
  const keep = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'XDG_RUNTIME_DIR'];
  return Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

/** Starts a task's container. Resolves to { name, exec(command), close() }. */
export async function startSandbox({ timeoutMs = BASH_TIMEOUT_MS, ...opts }) {
  const name = `agent-bench-${randomBytes(6).toString('hex')}`;
  const env = dockerClientEnv();
  try {
    await execFileP('docker', dockerRunArgs({ ...opts, name }), { env });
  } catch (e) {
    const why = `${e.stderr ?? ''}`.trim() || e.message;
    throw new Error(
      `Could not start the sandbox container (${why}). Build the image and network first: tools/agent-bench/sandbox/setup.sh`,
    );
  }
  return {
    name,
    exec(command) {
      return runArgv(['docker', ...dockerExecArgs(name, command, timeoutMs)], {
        env,
        // Host-side backstop, should the container stop answering.
        timeoutMs: timeoutMs + (KILL_GRACE_S + 5) * 1000,
        // `timeout` exits 124 (TERM worked) or 137 (KILL was needed).
        isTimeout: (code, ms) => (code === 124 || code === 137) && ms >= timeoutMs - 250,
      });
    },
    async close() {
      await execFileP('docker', ['rm', '--force', name], { env }).catch(() => {});
    },
  };
}
