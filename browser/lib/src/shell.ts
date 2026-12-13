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
  /** Of those, the edits held for review (`holdEdit`), not saved yet. */
  held: string[];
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

/**
 * The data commands, as a model reads them in the tool's description
 * (`shellToolDescription`). The Rust side has the same lines as
 * `verbs::HELP`; `destroy` and `share` are left out because a script in the
 * app may not delete or change who has access.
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
    ? 'Changes are made as the person. An edit to an existing resource is shown to the person to keep or undo; a new resource is saved at once. A script cannot delete or change who has access: use the tools for that. A select column takes a tag by its name (status=Lead). A short ref like #QyJIHE1k works wherever a subject does.'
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

  if (ran.held.length > 0) {
    line(
      `[shown to the person to keep or undo, not saved yet: ${ran.held.join(' ')}]`,
    );
  }

  for (const failure of ran.unsaved) line(`[not saved: ${failure}]`);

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
  ) as Omit<ShellResult, 'changed' | 'held' | 'unsaved'> & {
    commits: string[];
  };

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
): Promise<Pick<ShellResult, 'changed' | 'held' | 'unsaved'>> {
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
    held: [...held],
    unsaved,
  };
}
