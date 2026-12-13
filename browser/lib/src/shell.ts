/**
 * The agent shell of `atomic_lib` for this store: one bash-like script, run
 * in the local database (WASM, in its worker) as the signed-in agent.
 *
 * Reads are the database's, through the rights check for the agent. A write
 * is a commit the script signs with the agent's key (handed over as a
 * WebCrypto key that can only sign) and the database checks as a server
 * would. The store then takes each commit in, so the open app shows it at
 * once, and sends it on its usual way: a new resource through the outbox as
 * its signed genesis, an edit as unsaved local ops that the next save signs.
 * See `planning/agent-shell.md`.
 */
import { commitIdOf, parseCommitJSON, type Commit } from './commit.js';
import type { Resource } from './resource.js';
import type { ClientDbShellRun } from './shell-signer.js';
import type { Store } from './store.js';

export interface ShellResult {
  stdout: string;
  stderr: string;
  /** Both streams in the order they were written, cut to the output limit. */
  output: string;
  exitCode: number;
  truncated: boolean;
  /** The resources the script created or changed. */
  changed: string[];
  /** Changes the script made that could not be saved, one line each. */
  unsaved: string[];
}

export interface RunShellOptions {
  /** `$DRIVE`: where commands work unless told otherwise. */
  drive?: string;
  /** `$DRIVES`: every drive the script may name. */
  drives?: string[];
  /** Whether the script may write. Default: read only. */
  write?: boolean;
  /**
   * Called with a copy of a resource as it was, before the script's edit to
   * it is shown. When given, an edit to a resource that existed before the
   * script is not saved: the caller decides (the assistant's edit review).
   */
  holdEdit?: (original: Resource) => void;
}

type ShellDb = { sh(run: ClientDbShellRun): Promise<string> };

function shellDb(store: Store): ShellDb | undefined {
  const db = store.getClientDb() as unknown as Partial<ShellDb> | undefined;

  return typeof db?.sh === 'function' ? (db as ShellDb) : undefined;
}

/** Whether {@link runShell} works here: it needs the WASM local database. */
export function canRunShell(store: Store): boolean {
  return shellDb(store) !== undefined;
}

export async function runShell(
  store: Store,
  script: string,
  opts: RunShellOptions = {},
): Promise<ShellResult> {
  const db = shellDb(store);
  const agent = store.getAgent();

  if (!db) {
    throw new Error('Scripts need the local database, which is not open here.');
  }

  if (!agent?.subject) throw new Error('Sign in to run a script.');

  const { commits, ...ran } = JSON.parse(
    await db.sh({
      script,
      agent: agent.subject,
      signKey: opts.write ? await agent.signingKey() : undefined,
      drive: opts.drive,
      drives: opts.drives?.join(' '),
    }),
  ) as Omit<ShellResult, 'changed' | 'unsaved'> & { commits: string[] };

  return {
    ...ran,
    ...(await adopt(store, commits.map(parseCommitJSON), opts.holdEdit)),
  };
}

/** Takes the commits a script made into the store and sends them on. */
async function adopt(
  store: Store,
  commits: Commit[],
  holdEdit: RunShellOptions['holdEdit'],
): Promise<Pick<ShellResult, 'changed' | 'unsaved'>> {
  const created = new Set<string>();
  const toSave = new Map<string, Resource>();
  const held = new Set<string>();
  const unsaved: string[] = [];

  for (const commit of commits) {
    const subject = commit.subject;

    if (!commit.loroUpdate) continue;

    if (commit.isGenesis) {
      store.applyIncoming({
        subject,
        loroBytes: commit.loroUpdate,
        commitId: commitIdOf(commit),
        source: 'local-post',
      });
      created.add(subject);

      // A drive no server hosts keeps the commit the database applied; any
      // other new resource goes out as this signed genesis.
      if (store.isUnhostedSubject(subject)) store.publishPeerCommit(commit);
      else store.outbox.setGenesisCommit(subject, commit);

      continue;
    }

    const resource = await store.getResource(subject);
    const review = !!holdEdit && !created.has(subject);

    if (review && !held.has(subject)) {
      holdEdit(resource.clone());
      held.add(subject);
    }

    if (!resource.importAsLocalEdit(commit.loroUpdate)) {
      unsaved.push(`${subject}: the change does not fit the open copy`);
    } else if (!review) {
      toSave.set(subject, resource);
    }
  }

  for (const subject of created) {
    const resource = store.resources.get(subject);

    if (resource) await store.notifyResourceManuallyCreated(resource);
  }

  if (created.size > 0) {
    await store.syncDirtyResources().catch(e => unsaved.push(String(e)));
  }

  for (const [subject, resource] of toSave) {
    await resource.save().catch(e => unsaved.push(`${subject}: ${e}`));
  }

  return {
    changed: [...new Set([...created, ...toSave.keys(), ...held])],
    unsaved,
  };
}
