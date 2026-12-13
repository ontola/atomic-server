/**
 * The agent shell of `atomic_lib` for this store: one bash-like script, run
 * in the local database (WASM, in its worker) as the signed-in agent.
 *
 * Reads are the database's, through the rights check for the agent. A write
 * is a commit the script signs with the agent's key (handed over as a
 * WebCrypto key that can only sign) and the database checks as a server
 * would. What a script wrote is saved there when the call returns; the
 * store then shows it and its outbox sends it on.
 * See `planning/agent-shell.md`.
 */
import type { Change, Frontiers, LoroDoc } from 'loro-crdt';
import { encodeB64 } from './base64.js';
import { commitIdOf, parseCommitJSON, type Commit } from './commit.js';
import { LoroLoader } from './loro-loader.js';
import { Resource } from './resource.js';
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
   * changed, with a copy as it was. The change is saved; `undo` takes it
   * back with a new change (the assistant's edit review).
   */
  onEdit?: (before: Resource, undo: () => Promise<void>) => void;
}

/**
 * The data commands, as a model reads them in the tool's description
 * (`shellToolDescription`). The Rust side has the same lines as
 * `verbs::HELP`; `destroy` and `share` are left out because a script in the
 * app may not delete or change grants.
 */
export const SHELL_COMMANDS = `  ls [SUBJECT]                            what is in the drive or a folder
  search WORDS [--parent SUBJECT]         full-text search in names, descriptions and document text
  query --class CLASS [--where prop=value] [--sort prop] [--limit N]   resources of a class
  cat SUBJECT...                          whole resources; cat --text SUBJECT prints a document's body
  set SUBJECT prop=value...               change properties (remove SUBJECT prop... drops them)
  create --class CLASS [--parent SUBJECT] prop=value...   new resources (--json - reads NDJSON)
  log SUBJECT                             versions, newest first, each with what it changed ({from, to} per property)
  cat --at VERSION SUBJECT                the resource at a version; revert SUBJECT VERSION makes it current again`;

/** What a model is told about the shell tool. `write`: whether scripts may change data. */
export function shellToolDescription(write: boolean): string {
  const rights = write
    ? 'Changes are made as the person and saved at once. The person is shown each edit to an existing resource and can undo it. A script cannot delete, change the read, write or append grants of a resource, or move a drive: use the tools for that. It can move a resource to another folder, which then decides who can read it. A select column takes a tag by its name (status=Lead). A short ref like #QyJIHE1k works wherever a subject does.'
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
    throw new Error(
      'Scripts need the local database, which is turned off or not open in this app (Settings, Sync, Developer, Local database).',
    );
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
  ) as Omit<ShellResult, 'changed'> & { commits: string[] };

  return {
    ...ran,
    changed: await adopt(store, commits.map(parseCommitJSON), opts.onEdit),
  };
}

/**
 * Takes what a script wrote into the store. The database holds it already, so
 * nothing is applied twice: the open copies are brought up to date and the
 * outbox sends each resource on. A new resource goes out as its signed
 * genesis. An edit is queued like a save made offline: the outbox signs what
 * the server does not have yet, from the open copy's last saved version, or
 * the whole document when the app had not opened it.
 */
async function adopt(
  store: Store,
  commits: Commit[],
  onEdit: RunShellOptions['onEdit'],
): Promise<string[]> {
  const created = new Set<string>();
  /** Per edited resource: its first edit, and where the open copy was saved to. */
  const edited = new Map<string, { update: Uint8Array; saved?: string }>();

  for (const commit of commits) {
    const subject = commit.subject;

    if (!commit.loroUpdate) continue;
    // A drive no server hosts has no outbox: its peers get the commit.
    const unhosted = store.isUnhostedSubject(subject);

    if (unhosted) store.publishPeerCommit(commit);

    if (commit.isGenesis) {
      store.applyIncoming({
        subject,
        loroBytes: commit.loroUpdate,
        commitId: commitIdOf(commit),
        source: 'local-post',
      });
      created.add(subject);
      if (!unhosted) store.outbox.setGenesisCommit(subject, commit);
    } else if (!edited.has(subject)) {
      edited.set(subject, {
        update: commit.loroUpdate,
        saved: store.resources.get(subject)?.getEncodedSaveCursor(),
      });
    }
  }

  await store.mergeFromLocalDatabase([...edited.keys()]);

  for (const [subject, { update, saved }] of edited) {
    if (!store.isUnhostedSubject(subject)) {
      store.outbox.markDirty(subject);

      // Not queued while the app holds this resource back (an edit in review).
      if (store.outbox.getEntry(subject)) {
        store.outbox.setBaseVersion(
          subject,
          saved ?? encodeB64(new LoroLoader.Loro.VersionVector(null).encode()),
        );
      }
    }

    if (!onEdit || created.has(subject)) continue;

    const doc = (await store.getResource(subject)).getLoroDoc();
    const frontiers = doc && versionBefore(doc, update);
    const before = new Resource(subject);

    if (
      frontiers &&
      before.importLoroUpdate(
        doc.forkAt(frontiers).export({ mode: 'snapshot' }),
      ).complete
    ) {
      onEdit(before, () => revertTo(store, subject, frontiers));
    }
  }

  for (const subject of created) {
    const resource = store.resources.get(subject);

    if (resource) await store.notifyResourceManuallyCreated(resource);
  }

  // What cannot be sent now stays in the outbox, which tries again.
  if (commits.length > 0) await store.syncDirtyResources().catch(() => {});

  return [...new Set([...created, ...edited.keys()])];
}

/** The version `update` was made on: what its newest change builds on. */
function versionBefore(
  doc: LoroDoc,
  update: Uint8Array,
): Frontiers | undefined {
  const meta = LoroLoader.Loro.decodeImportBlobMeta(update, false);
  const start = meta.partialStartVersionVector.toJSON();
  let first: Change | undefined;
  let newest = -1;

  for (const [peer, end] of meta.partialEndVersionVector.toJSON()) {
    const last = doc.getChangeAt({ peer, counter: end - 1 });

    if (last.lamport > newest) {
      newest = last.lamport;
      first = doc.getChangeAt({ peer, counter: start.get(peer) ?? 0 });
    }
  }

  return first?.deps;
}

/** New changes that make a resource what it was at `frontiers`, saved like any edit. */
async function revertTo(
  store: Store,
  subject: string,
  frontiers: Frontiers,
): Promise<void> {
  const resource = await store.getResource(subject);
  const doc = resource.getLoroDoc();

  if (!doc) throw new Error('Loro is not available.');

  resource.sealPendingEdits();
  resource.markDirty();
  doc.revertTo(frontiers);
  await resource.save();
}
