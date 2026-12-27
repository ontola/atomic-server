import type { Store } from '@tomic/lib';
import { desktopServers } from './managed/desktopDrive';
import { serverURLStorage } from './serverURLStorage';
import { getLocalServerOrigin, isRunningInTauri } from './tauri';

/**
 * Offline backup: an encrypted copy of the person's drives in a folder. The
 * desktop app's node does all of it (`desktop/src/folder_backup.rs`); this side
 * starts a pass now and then and says on which server a drive is hosted.
 * See `planning/offline-drive-backup.md`.
 */

/** Why the backup of a drive is not complete. Mirrors the Rust `Problem`. */
export type BackupProblem =
  | { kind: 'not-here' }
  | { kind: 'unsupported' }
  | { kind: 'host-unreachable' }
  | { kind: 'files-missing'; count: number; names: string[] }
  | { kind: 'too-large' }
  | { kind: 'newer-version' }
  | { kind: 'unreadable'; count: number }
  | { kind: 'failed'; detail: string };

export interface BackedUpDrive {
  subject: string;
  name: string;
  /** Whether the person wants it in the backup. */
  included: boolean;
  /** Whether this computer holds it. */
  here: boolean;
  report: {
    lastBackup: number | null;
    /** Empty when the backup is complete. */
    problems: BackupProblem[];
    written: number;
  };
}

export interface FolderBackupStatus {
  folder: string | null;
  /** `away`: the disk is not connected. `busy`: another app is using it. */
  state: 'off' | 'ready' | 'away' | 'busy';
  /** Why the last pass did not get through. Null once one did. */
  failed: string | null;
  drives: BackedUpDrive[];
  /** Set while a backup or a restore runs. */
  progress: {
    restoring: boolean;
    drive: string;
    done: number;
    total: number;
  } | null;
}

/** What there is to restore in a folder. */
export interface FolderBackupContents {
  /** Null when there is no backup in the folder. */
  folder: string | null;
  drives: { subject: string; name: string; lastBackup: number | null }[];
  /** Drives that were backed up with another secret. */
  otherIdentity: number;
  /** Drives that a newer version of the app backed up. */
  newerVersion: number;
}

export interface RestoredDrive {
  subject: string;
  name: string;
  resources: number;
  files: number;
  problems: BackupProblem[];
}

/** Desktop only: a browser cannot keep a folder up to date by itself. */
export const isFolderBackupAvailable = (): boolean => isRunningInTauri();

async function call<T>(
  store: Store,
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const agent = store.getAgent()?.subject;
  if (!agent) throw new Error('Sign in first.');
  const { invoke } = await import('@tauri-apps/api/core');

  // The node refuses when it still runs as another account.
  return invoke<T>(`folder_backup_${command}`, { ...args, agent });
}

export const getFolderBackup = (store: Store) =>
  call<FolderBackupStatus>(store, 'status');

/** Let the person pick the folder. False when they cancel. */
export const chooseBackupFolder = (store: Store) =>
  call<boolean>(store, 'choose');

/** Stop backing up. What is in the folder stays. */
export const stopFolderBackup = (store: Store) => call<void>(store, 'stop');

export const includeInFolderBackup = (
  store: Store,
  drive: string,
  included: boolean,
) => call<void>(store, 'include', { drive, included });

/** Let the person pick a backup to restore. Null when they cancel. */
export const openFolderBackup = (store: Store) =>
  call<FolderBackupContents | null>(store, 'open');

/** Restore `drives` from the backup that was opened last. */
export const restoreFolderBackup = (store: Store, drives: string[]) =>
  call<RestoredDrive[]>(store, 'restore', { drives });

/** Hosted drives and their servers: this computer can be behind on those. */
async function hostsOf(
  store: Store,
  drives: BackedUpDrive[],
): Promise<Record<string, string>> {
  const servers = desktopServers(store);
  // Settles when the account can't be read, and then what was known counts.
  await servers?.account;
  const chosen = serverURLStorage.chosenOverEmbeddedNode();
  const hosts: Record<string, string> = {};
  const subjects = drives
    .filter(drive => drive.included)
    .map(drive => drive.subject);
  // Says which drives there are, also on a computer that does not have it yet.
  const personal = await store
    .getAgent()
    ?.privateDriveSubject()
    .catch(() => undefined);
  if (personal) subjects.push(personal);

  for (const subject of subjects) {
    if (store.isUnhostedDrive(subject)) continue;
    const host = servers?.hostOf(subject) ?? chosen;
    if (host && host !== getLocalServerOrigin()) hosts[subject] = host;
  }

  return hosts;
}

/** One pass, or nothing when no folder is chosen or it is not there. */
export async function runFolderBackup(
  store: Store,
): Promise<FolderBackupStatus> {
  const status = await getFolderBackup(store);
  if (status.state !== 'ready' || status.progress) return status;
  const hosts = await hostsOf(store, status.drives);

  return call<FolderBackupStatus>(store, 'run', { hosts });
}

/** Tells when `getFolderBackup` has a new answer. Returns how to stop. */
export function onFolderBackupChanged(listener: () => void): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;

  (async () => {
    const { listen } = await import('@tauri-apps/api/event');
    const off = await listen('folder-backup-changed', listener);
    if (stopped) off();
    else unlisten = off;
  })().catch(() => undefined);

  return () => {
    stopped = true;
    unlisten?.();
  };
}

const FIRST_PASS_MS = 60_000;
const PASS_EVERY_MS = 15 * 60_000;

/** Keep the backup up to date while the app is open. */
export function installFolderBackups(store: Store): () => void {
  const pass = () => {
    if (!store.getAgent()) return;
    void runFolderBackup(store).catch(error =>
      console.warn('[backup] the pass did not run', error),
    );
  };

  // Not at once: the start of the app has better things to do.
  const first = setTimeout(pass, FIRST_PASS_MS);
  const timer = setInterval(pass, PASS_EVERY_MS);

  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
