/**
 * The agent shell of `atomic_lib` for this store: one bash-like script, run
 * in the local database (WASM, in its worker) as the signed-in agent.
 *
 * Reads are the database's, through the rights check for the agent. A write
 * is a commit the script signs with the agent's key (handed over as a
 * WebCrypto key that can only sign) and the database checks as a server
 * would. What a script wrote is saved there when the call returns; the
 * store then shows it and its outbox sends it on.
 *
 * Without a local database a host app can run the script elsewhere
 * ({@link setShellRunner}): the desktop app does so on its embedded node.
 * See `planning/agent-shell.md`.
 */
import type { LoroDoc, PeerID } from 'loro-crdt';
import { encodeB64 } from './base64.js';
import { commitIdOf, parseCommitJSON, type Commit } from './commit.js';
import { LoroLoader } from './loro-loader.js';
import { Resource } from './resource.js';
import { spanOfPeer, undoSpan, type Span } from './undo-span.js';
import type { ClientDbShellRun } from './shell-signer.js';
import type { Store } from './store.js';

export interface ShellResult {
  stdout: string;
  stderr: string;
  /** Both streams in the order they were written, cut to the output limit. */
  output: string;
  exitCode: number;
  truncated: boolean;
  /** The resources the script created or changed. All of it is saved. */
  changed: string[];
  /** Those of `changed` that the script made. */
  created: string[];
  /**
   * What the script asked to delete. Nothing of it is deleted: the caller
   * asks the person first, once for the whole script, and then does it.
   */
  deletes: string[];
}

export interface RunShellOptions {
  /** `$DRIVE`: where commands work unless told otherwise. */
  drive?: string;
  /** `$DRIVES`: every drive the script may name. */
  drives?: string[];
  /** Whether the script may write. Default: read only. */
  write?: boolean;
  /**
   * Called for every resource that existed before the script and that it
   * changed, with a copy as it was. The change is saved; `undo` takes back
   * what this script changed, with new changes, and leaves what was changed
   * after it (the assistant's edit review).
   */
  onEdit?: (before: Resource, undo: () => Promise<void>) => void;
}

/**
 * The data commands, as a model reads them in the tool's description
 * (`shellToolDescription`). The Rust side has the same lines as
 * `verbs::HELP`; `share` is left out because a script in the app may not change
 * grants, and `destroy` only hands back what it wants deleted.
 */
export const SHELL_COMMANDS = `  ls [-l] [SUBJECT]  what is in the drive, a folder or a table
  search WORDS [--parent SUBJECT]  full-text search in names, descriptions and document text
  query --class CLASS [--where prop=value] [--sort prop] [--limit N]  resources of a class
  cat SUBJECT...  whole resources; cat --text SUBJECT prints a document's body
  set SUBJECT prop=value...  change properties (remove SUBJECT prop... drops them)
  destroy SUBJECT...  move to the Trash, after the script: the person is asked once, about all of it
  create --class CLASS [--parent SUBJECT] prop=value...  new resources (--json - reads NDJSON); a row: create --parent TABLE prop=value...
  log SUBJECT  versions, newest first, each with what it changed ({from, to} per property)
  cat --at VERSION SUBJECT  the resource at a version; revert SUBJECT VERSION makes it current again`;

/** What a model is told about the shell tool. `write`: whether scripts may change data. */
export function shellToolDescription(write: boolean): string {
  const rights = write
    ? 'Changes are made as the person and saved at once. The person is shown each edit to an existing resource and can undo it. A script cannot change the read, write or append grants of a resource, or move a drive: use the tools for that. It can move a resource to another folder, which then decides who can read it. A select column takes a tag by its name (status=Lead). A script takes a short ref like #QyJIHE1k for a subject.'
    : 'Scripts here only read: the commands that change data are refused.';

  return `Runs a bash script against the person's data and returns what it printed, with the exit code when it is not 0. ${rights}
Bash grammar with built-in commands only: no file system, no network, no other programs. Data commands print one JSON object per line, keyed by property shortname, with the subject as @id; pipe them into jq. Prefer one script that reads, filters and counts over many separate tool calls.
${SHELL_COMMANDS}
Text: jq grep sed head tail wc sort uniq cut tr echo printf cat test xargs date base64 tee. Shell: pipes, ; && ||, variables, $(...), $((...)), for, while read, if, case, functions, > >> < <<EOF. Files written with > are kept in a scratch space between calls. COMMAND --help has the options; help lists everything.
$DRIVE is the drive commands work in unless you pass --drive or a subject, $DRIVES every drive of the person, $AGENT who they are. Scripts see what is saved on this device.
Example: query --class document --limit 5 | jq -r '.name'`;
}

/** A script's result as a model reads it: the output as a terminal shows it. */
export function shellResultText(ran: ShellResult): string {
  let text = ran.output;

  const line = (extra: string) => {
    if (text && !text.endsWith('\n')) text += '\n';
    text += extra;
  };

  if (ran.exitCode !== 0) line(`[exit code: ${ran.exitCode}]`);

  return text || '(no output)';
}

type ShellDb = { sh(run: ClientDbShellRun): Promise<string> };

/** One script for a {@link ShellRunner}: it signs with a key of its own. */
export type ShellRunnerRun = Omit<ClientDbShellRun, 'signKey'> & {
  /** Whether the script may write. */
  write: boolean;
};

/**
 * Runs a script on the server this store works with, as the signed-in agent,
 * and answers what `ClientDb.sh` does (JSON, with the commits it made). That
 * server has stored those commits already. Rejects, with a text for the
 * model, where it cannot run.
 */
export type ShellRunner = (run: ShellRunnerRun) => Promise<string>;

const shellRunners = new WeakMap<Store, ShellRunner>();

/** Where {@link runShell} runs a script when there is no local database. */
export function setShellRunner(store: Store, runner?: ShellRunner): void {
  if (runner) shellRunners.set(store, runner);
  else shellRunners.delete(store);
}

function shellDb(store: Store): ShellDb | undefined {
  const db = store.getClientDb() as unknown as Partial<ShellDb> | undefined;

  return typeof db?.sh === 'function' ? (db as ShellDb) : undefined;
}

/** Whether {@link runShell} works here: it needs the WASM local database, or a
 *  {@link ShellRunner}. */
export function canRunShell(store: Store): boolean {
  return shellDb(store) !== undefined || shellRunners.has(store);
}

export async function runShell(
  store: Store,
  script: string,
  opts: RunShellOptions = {},
): Promise<ShellResult> {
  const db = shellDb(store);
  const runner = db ? undefined : shellRunners.get(store);
  const agent = store.getAgent();

  if (!db && !runner) {
    throw new Error(
      'Scripts need the local database, which is turned off or not open in this app (Settings, Sync, Developer, Local database).',
    );
  }

  if (!agent?.subject) throw new Error('Sign in to run a script.');

  const run = {
    script,
    agent: agent.subject,
    drive: opts.drive,
    drives: opts.drives?.join(' '),
  };
  const { commits, ...ran } = JSON.parse(
    runner
      ? await runner({ ...run, write: !!opts.write })
      : await db!.sh({
          ...run,
          signKey: opts.write ? await agent.signingKey() : undefined,
        }),
  ) as Omit<ShellResult, 'changed' | 'created'> & { commits: string[] };

  return {
    ...ran,
    deletes: [...new Set(ran.deletes)],
    ...(await adopt(
      store,
      commits.map(parseCommitJSON),
      opts.onEdit,
      !!runner,
    )),
  };
}

/**
 * Takes what a script wrote into the store. The database holds it already, so
 * nothing is applied twice: the open copies are brought up to date and the
 * outbox sends each resource on. A new resource goes out as its signed
 * genesis. An edit is queued like a save made offline: the outbox signs what
 * the server does not have yet, from the open copy's last saved version, or
 * the whole document when the app had not opened it.
 *
 * `sent`: the server ran the script, so it has everything and nothing is
 * queued. The open copies are then brought up to date from that server.
 */
async function adopt(
  store: Store,
  commits: Commit[],
  onEdit: RunShellOptions['onEdit'],
  sent: boolean,
): Promise<Pick<ShellResult, 'changed' | 'created'>> {
  const created = new Set<string>();
  /** Per edited resource: the script's edits, and where the open copy was saved to. */
  const edited = new Map<string, { updates: Uint8Array[]; saved?: string }>();

  for (const commit of commits) {
    const subject = commit.subject;

    if (!commit.loroUpdate) continue;
    // A drive no server hosts has no outbox: its peers get the commit.
    const unhosted = store.isUnhostedSubject(subject);

    if (unhosted && !sent) store.publishPeerCommit(commit);

    if (commit.isGenesis) {
      store.applyIncoming({
        subject,
        loroBytes: commit.loroUpdate,
        commitId: commitIdOf(commit),
        source: 'local-post',
      });
      created.add(subject);
      if (!unhosted && !sent) store.outbox.setGenesisCommit(subject, commit);
    } else if (edited.has(subject)) {
      edited.get(subject)!.updates.push(commit.loroUpdate);
    } else {
      edited.set(subject, {
        updates: [commit.loroUpdate],
        saved: store.resources.get(subject)?.getEncodedSaveCursor(),
      });
    }
  }

  await store.mergeFromLocalDatabase([...edited.keys()]);

  for (const [subject, { updates, saved }] of edited) {
    if (!sent && !store.isUnhostedSubject(subject)) {
      store.outbox.markDirty(subject);
      store.outbox.setBaseVersion(
        subject,
        saved ?? encodeB64(new LoroLoader.Loro.VersionVector(null).encode()),
      );
    }

    if (!onEdit || created.has(subject)) continue;

    const doc = (await store.getResource(subject)).getLoroDoc();
    const span = doc && scriptSpan(doc, updates);
    const before = new Resource(subject);

    if (
      span &&
      before.importLoroUpdate(
        doc.forkAt(span.before).export({ mode: 'snapshot' }),
      ).complete
    ) {
      onEdit(before, () => undoSpan(store, subject, span));
    }
  }

  for (const subject of created) {
    const resource = store.resources.get(subject);

    if (resource) await store.notifyResourceManuallyCreated(resource);
  }

  // What cannot be sent now stays in the outbox, which tries again.
  if (!sent && commits.length > 0)
    await store.syncDirtyResources().catch(() => {});

  return {
    changed: [...new Set([...created, ...edited.keys()])],
    created: [...created],
  };
}

/**
 * The span of a script's commits to one resource. They follow each other in
 * the database, so it runs from what the first one builds on to the last
 * one's newest change.
 */
function scriptSpan(doc: LoroDoc, updates: Uint8Array[]): Span | undefined {
  const first = newestPeer(doc, updates[0]);
  const last = newestPeer(doc, updates[updates.length - 1]);

  if (!first || !last) return undefined;

  return {
    before: spanOfPeer(doc, first.peer, first.start, first.end).before,
    after: spanOfPeer(doc, last.peer, last.start, last.end).after,
  };
}

/** The peer whose change is the newest in `update`, with its counters there. */
function newestPeer(
  doc: LoroDoc,
  update: Uint8Array,
): { peer: PeerID; start: number; end: number } | undefined {
  const meta = LoroLoader.Loro.decodeImportBlobMeta(update, false);
  const start = meta.partialStartVersionVector.toJSON();
  const known = doc.oplogVersion().toJSON();
  let found: { peer: PeerID; start: number; end: number } | undefined;
  let newest = -1;

  for (const [peer, end] of meta.partialEndVersionVector.toJSON()) {
    // The open copy could not be brought up to date: no Undo, but no failure
    // of a script that did run.
    if ((known.get(peer) ?? 0) < end) return undefined;
    const lamport = doc.getChangeAt({ peer, counter: end - 1 }).lamport;

    if (lamport > newest) {
      newest = lamport;
      found = { peer, start: start.get(peer) ?? 0, end };
    }
  }

  return found;
}
