// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import {
  Agent,
  canRunShell,
  commits,
  JSCryptoProvider,
  runShell,
  Store,
} from '@tomic/lib';

const invoke = vi.hoisted(() => vi.fn());
const isDriveOnThisComputer = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./managed/desktopDrive', () => ({ isDriveOnThisComputer }));

const { runScriptsOnNode } = await import('./nodeShell');

const HERE = 'atomic:here';
const HOSTED = 'atomic:hosted';

let store: Store;

/** What the node answers. */
const ran = (over: Record<string, unknown> = {}) => ({
  stdout: '',
  stderr: '',
  output: '',
  exitCode: 0,
  truncated: false,
  changed: [],
  commits: [],
  ...over,
});

beforeEach(async () => {
  invoke.mockReset().mockResolvedValue(ran({ output: 'Plans' }));
  isDriveOnThisComputer
    .mockReset()
    .mockImplementation(async (_store, drive) => drive === HERE);
  const keys = await Agent.generateKeyPair();
  store = new Store({
    serverUrl: 'http://localhost:9883',
    connect: false,
    requireOnlineWrites: true,
  });
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  runScriptsOnNode(store);
});

it('runs a script on the node, as the signed-in agent and without its key', async () => {
  expect(canRunShell(store)).toBe(true);

  const result = await runShell(store, 'ls', {
    drive: HERE,
    drives: [HERE, HOSTED],
  });

  expect(result).toMatchObject({ output: 'Plans', changed: [], created: [] });
  expect(invoke.mock.calls).toEqual([
    [
      'run_script',
      {
        call: {
          script: 'ls',
          agent: store.getAgent()!.subject,
          drive: HERE,
          // The node refuses everything outside these.
          drives: [HERE],
          write: false,
        },
      },
    ],
  ]);

  await runShell(store, 'ls', { drive: HERE, write: true });
  expect(invoke.mock.calls[1][1].call.write).toBe(true);
});

it('does not run in a drive that the page shows from another server', async () => {
  await expect(
    runShell(store, 'ls', { drive: HOSTED, drives: [HERE, HOSTED] }),
  ).rejects.toThrow(/on another server.*nothing was read or changed/);
  await expect(runShell(store, 'ls')).rejects.toThrow(/on another server/);
  expect(invoke).not.toHaveBeenCalled();
});

it('says that $DRIVES misses drives, when the script uses it', async () => {
  const { output } = await runShell(store, 'echo $DRIVES', {
    drive: HERE,
    drives: [HERE, HOSTED],
  });
  expect(output).toMatch(/^Plans\n\[1 of the person's drives left out/);
});

it('says so when the drive moved while the script changed it', async () => {
  // Nothing in it for the store to show.
  const commit = JSON.stringify({
    [commits.properties.subject]: 'atomic:note',
    [commits.properties.signer]: store.getAgent()!.subject,
    [commits.properties.createdAt]: 1,
    [commits.properties.signature]: 'c2ln',
  });
  let moved = false;
  isDriveOnThisComputer.mockImplementation(async () => !moved);
  invoke.mockImplementation(async () => {
    moved = true;

    return ran({ commits: [commit] });
  });

  const { output } = await runShell(store, 'set x name=y', {
    drive: HERE,
    write: true,
  });
  expect(output).toMatch(/moved this drive to its server/);
});

it('passes on why the node refused', async () => {
  invoke.mockRejectedValue(
    "Scripts cannot run: this computer's node is not signed in as the person using the app.",
  );
  await expect(runShell(store, 'ls', { drive: HERE })).rejects.toMatch(
    /not signed in as/,
  );
});
