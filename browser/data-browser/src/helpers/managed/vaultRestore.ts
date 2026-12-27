import { LoroDoc } from 'loro-crdt';
import {
  blobHashHex,
  canonicalizeScheme,
  core,
  dataBrowser,
  enableLoro,
  isAgentSubject,
  isPropertySubject,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  mergeImportedIntoStore,
  readVaultSnapshot,
  restoreDrive,
  restoreDriveFiles,
  type BlobRestoreOutcome,
  type RestoreOutcome,
  type ScratchVaultDb,
  type VaultCapableDb,
  type VaultKeyOps,
} from './vault';
import { addFile, type VaultFiles } from './vaultFiles';
import { storeReleases } from './vaultReleases';

type Json = unknown;

/** Root containers a doc may or may not have created yet carry no state. */
function withoutEmptyRoots(json: Json): Json {
  if (!json || typeof json !== 'object') return json;

  return Object.fromEntries(
    Object.entries(json).filter(([, value]) => {
      if (value && typeof value === 'object') {
        return Object.keys(value).length > 0;
      }

      return value !== '' && value !== undefined;
    }),
  );
}

function sameJson(a: Json, b: Json): boolean {
  if (a === b) return true;

  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;

  if (Array.isArray(a) !== Array.isArray(b)) return false;

  const keysA = Object.keys(a);

  return (
    keysA.length === Object.keys(b).length &&
    keysA.every(
      key =>
        key in b &&
        sameJson(
          (a as Record<string, Json>)[key],
          (b as Record<string, Json>)[key],
        ),
    )
  );
}

function sameState(a: LoroDoc, b: LoroDoc): boolean {
  return sameJson(withoutEmptyRoots(a.toJSON()), withoutEmptyRoots(b.toJSON()));
}

/** Whether `doc` holds every operation the frontiers name. */
function knowsFrontiers(
  doc: LoroDoc,
  frontiers: ReturnType<LoroDoc['frontiers']>,
) {
  const seen = doc.oplogVersion().toJSON();

  return frontiers.every(f => (seen.get(f.peer) ?? 0) > f.counter);
}

/**
 * Make `doc` hold exactly the state of `snapshot`, as one new local change.
 *
 * `revertTo` writes new operations on top of the existing history instead of
 * rewinding it, so the change merges and syncs like any edit and a later undo
 * or the History page still sees what was there before. When the snapshot is an
 * older point of this very doc (the normal case) nothing is imported; only when
 * `doc` lacks the snapshot's operations are they imported first, which
 * `revertTo` needs in order to name the version it returns to.
 *
 * Throws, leaving `doc` unchanged, when the result would not equal the
 * snapshot, rather than keeping an approximation. Returns whether it changed.
 */
export function revertDocToSnapshot(
  doc: LoroDoc,
  snapshot: Uint8Array,
): { changed: boolean; imported: boolean } {
  const target = new LoroDoc();

  target.import(snapshot);

  if (sameState(doc, target)) return { changed: false, imported: false };

  const frontiers = target.frontiers();
  const imported = !knowsFrontiers(doc, frontiers);
  // Rehearse on a copy: a failure must not leave half a revert in the doc.
  const probe = doc.fork();

  if (imported) probe.import(snapshot);

  probe.revertTo(frontiers);

  if (!sameState(probe, target)) {
    throw new Error('The state of this snapshot could not be rebuilt exactly.');
  }

  if (imported) doc.import(snapshot);

  doc.revertTo(frontiers);

  return { changed: true, imported };
}

/**
 * Resources that exist now but not in the snapshot, reduced to the ones that
 * need moving: anything under another new resource goes along with it.
 */
export function newTopLevelSubjects(
  current: string[],
  snapshot: Set<string>,
  parentOf: (subject: string) => string | undefined,
): string[] {
  const added = current.filter(subject => !snapshot.has(subject));
  const addedSet = new Set(added);

  return added.filter(subject => {
    const parent = parentOf(subject);

    return !parent || !addedSet.has(parent);
  });
}

const BLOB_PROP = 'https://atomicdata.dev/properties/blob';
const CHUNKS_PROP = 'https://atomicdata.dev/properties/chunks';
const INTERNAL_ID_PROP = 'https://atomicdata.dev/properties/internalId';
const BLAKE3_HEX = /^[0-9a-f]{64}$/;

/**
 * The files a snapshot's File resources reference: plain BLAKE3 hashes from
 * `internalId`, with those of its `chunks` (a list of blob references). The
 * snapshot, not the drive as it is now, decides which file bytes a restore to
 * it needs.
 */
export function snapshotFiles(states: Iterable<Uint8Array>): VaultFiles {
  const files: VaultFiles = new Map();

  for (const bytes of states) {
    const doc = new LoroDoc();

    doc.import(bytes);
    const properties = doc.getMap('properties').toJSON() as Record<
      string,
      unknown
    >;
    const id = String(properties[INTERNAL_ID_PROP]).toLowerCase();
    if (properties[BLOB_PROP] === undefined || !BLAKE3_HEX.test(id)) continue;

    const refs = properties[CHUNKS_PROP];
    const chunks = (Array.isArray(refs) ? refs : [])
      .map(ref => blobHashHex(String(ref))?.toLowerCase() ?? '')
      .filter(hash => BLAKE3_HEX.test(hash));

    addFile(files, id, chunks);
  }

  return files;
}

/** The package hashes of plugin Releases, given as JSON. */
function releasePackages(releases: Iterable<string>): string[] {
  return [...releases].flatMap(json => JSON.parse(json).package ?? []);
}

export type SnapshotRestoreOutcome = RestoreOutcome & {
  /** Resources whose state was rewritten to the snapshot's. */
  reverted: number;
  /** File bytes of the snapshot's files. Absent when the db cannot store files. */
  blobs?: BlobRestoreOutcome;
};

/**
 * Overwrite a drive with the state it had at a snapshot.
 *
 * The overwrite is written as new changes to the drive's live resources and
 * saved through the normal resource path, so it syncs to the server and to
 * every other device like any edit. Nothing is hard-deleted:
 * - resources in the snapshot are reverted to it (which also takes them out of
 *   the Trash if they sit there now, since the Trash is just a parent);
 * - resources the snapshot lacks are moved to the Trash;
 * - resources the snapshot has but this device no longer holds are imported
 *   from the snapshot's checkpoint as they were.
 */
export async function restoreDriveToSnapshot({
  store,
  db,
  drive,
  drivePseudonym,
  driveKey,
  keyEpoch,
  snapshotId,
  openScratchDb,
  sealReleases,
  listDriveSubjects,
  onProgress,
}: {
  store: Store;
  db: VaultCapableDb;
  drive: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  keyEpoch: number;
  snapshotId: string;
  openScratchDb: () => Promise<ScratchVaultDb>;
  /** Without it, plugin Releases are not brought back. */
  sealReleases?: VaultKeyOps['vaultSealReleases'];
  listDriveSubjects: (drive: string) => Promise<string[]>;
  /** 0 to 1 over reading the snapshot and applying it. */
  onProgress?: (fraction: number) => void;
}): Promise<SnapshotRestoreOutcome> {
  await enableLoro();

  drive = pureId(drive);
  const { state, leftOut, releases, sealed } = await readVaultSnapshot({
    driveSubject: drive,
    drivePseudonym,
    snapshotId,
    driveKey,
    keyEpoch,
    openScratchDb,
    onProgress: (done, total) => onProgress?.(0.2 * (total ? done / total : 1)),
  });
  // Checkpoints carry the profiles named in the drive's access rules.
  // They have no parent and can be shared by other drives. A rollback must
  // never revert a profile, trash it, or expect it in the drive's child index.
  const snapshots = new Map<string, Uint8Array>();

  for (const [subject, bytes] of state) {
    const id = pureId(subject);
    if (!isAgentSubject(id)) snapshots.set(id, bytes);
  }

  if (!snapshots.has(drive)) {
    throw new Error('This snapshot does not contain the selected drive.');
  }

  // The snapshot had these, so they are not new, but its copy of them belongs
  // to another drive: leave them as they are.
  const untouched = new Set([...leftOut].map(pureId));
  const current = (await listDriveSubjects(drive))
    .map(pureId)
    .filter(id => !isAgentSubject(id) && !untouched.has(id));
  const currentSet = new Set(current);
  const wanted = [...snapshots.keys()];
  const wantedSet = new Set(wanted);
  const missing = wanted.filter(subject => !currentSet.has(subject));

  const outcome: SnapshotRestoreOutcome = {
    packsRead: 0,
    resourcesRestored: 0,
    tombstonesApplied: 0,
    objectsSkipped: 0,
    objectsUnreadable: 0,
    reverted: 0,
  };

  if (missing.length > 0) {
    const imported = await restoreDrive({
      db,
      driveSubject: drive,
      drivePseudonym,
      // Not as this device's lane: to that, the snapshot is older than what
      // was permanently deleted since, and would lose to it.
      ownLane: false,
      driveKey,
      keyEpoch,
      source: async () => sealed,
    });

    await mergeImportedIntoStore(store, imported);

    if (imported.packsRead !== 1 || imported.objectsUnreadable > 0) {
      throw new Error('Some snapshot items are still missing after import.');
    }

    const recovered = new Set((await listDriveSubjects(drive)).map(pureId));

    if (missing.some(subject => !recovered.has(subject))) {
      throw new Error('Some snapshot items are still missing after import.');
    }

    outcome.packsRead = imported.packsRead;
    outcome.resourcesRestored += missing.length;
  }

  // An Installation rolled back to an older Release needs that one here again.
  if (releases.size > 0 && sealReleases) {
    await storeReleases(db, releases, sealReleases);
  }

  const failures: string[] = [];
  const present = wanted.filter(subject => currentSet.has(subject));
  const parents = new Map<string, string | undefined>();
  let done = 0;

  for (const subject of present) {
    try {
      const changed = await revertResource(
        store,
        drive,
        subject,
        snapshots.get(subject)!,
      );

      if (changed) outcome.reverted++;
    } catch (e) {
      failures.push(`${subject}: ${(e as Error).message}`);
    }

    onProgress?.(0.2 + 0.7 * (++done / Math.max(1, present.length)));
  }

  outcome.resourcesRestored += outcome.reverted;

  // Moving a newly added parent can hide a snapshot item whose revert
  // failed. Only move items aside after restoring the snapshot's resources.
  if (failures.length === 0) {
    const added = current.filter(subject => !wantedSet.has(subject));
    const trashFolder = (await store.getResource(drive)).get(
      dataBrowser.properties.trashFolder,
    ) as string | undefined;

    for (const subject of added) {
      try {
        const parent = (await store.getResource(subject)).get(
          core.properties.parent,
        );
        parents.set(
          subject,
          typeof parent === 'string' ? pureId(parent) : undefined,
        );
      } catch (e) {
        failures.push(`${subject}: ${(e as Error).message}`);
      }
    }

    if (failures.length === 0) {
      for (const subject of newTopLevelSubjects(current, wantedSet, s =>
        parents.get(s),
      )) {
        if (
          (trashFolder && subject === pureId(trashFolder)) ||
          isPropertySubject(subject)
        )
          continue;

        try {
          if (await store.trash(subject, drive)) outcome.tombstonesApplied++;
        } catch (e) {
          failures.push(`${subject}: ${(e as Error).message}`);
        }
      }
    }
  }

  // The snapshot's resources name its files; their bytes come from the vault.
  // Done before reporting failures so a partial restore still brings back the
  // files it can.
  const files = snapshotFiles(snapshots.values());

  for (const hash of releasePackages(releases.values()))
    addFile(files, hash, []);

  outcome.blobs = await restoreDriveFiles({
    db,
    driveSubject: drive,
    drivePseudonym,
    driveKey,
    keyEpoch,
    files,
  });

  onProgress?.(1);

  if (failures.length > 0) {
    throw new Error(
      `${failures.length} items could not be restored (${failures[0]}).`,
    );
  }

  return outcome;
}

/** Match the local drive index across legacy IDs and view URLs. */
function pureId(subject: string): string {
  return canonicalizeScheme(subject.split(/[?#]/)[0]);
}

/**
 * Revert one resource through its live doc and save it. The drive's Trash
 * folder is kept as it is now: it is where this restore puts things.
 */
async function revertResource(
  store: Store,
  drive: string,
  subject: string,
  snapshot: Uint8Array,
): Promise<boolean> {
  const resource: Resource = await store.getResource(subject);
  const doc = resource.getLoroDoc();

  if (!doc) throw new Error('Loro is not available.');

  const trash = resource.get(dataBrowser.properties.trashFolder) as
    | string
    | undefined;

  resource.sealPendingEdits();

  const { changed, imported } = revertDocToSnapshot(doc, snapshot);

  if (!changed) return false;

  resource.markDirty();

  // Ops that arrived by import are not ours to sign; send the whole doc, which
  // the server accepts idempotently.
  if (imported) resource.clearLoroSaveCursor();

  await resource.save();

  if (
    subject === drive &&
    (resource.get(dataBrowser.properties.trashFolder) as string | undefined) !==
      trash
  ) {
    if (trash) await resource.set(dataBrowser.properties.trashFolder, trash);
    else resource.remove(dataBrowser.properties.trashFolder);

    await resource.save();
  }

  return true;
}
