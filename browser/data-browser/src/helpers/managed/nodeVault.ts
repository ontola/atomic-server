// @wc-ignore-file
// Cloud Vault against this device's embedded node, for the desktop and Android
// apps.
//
// In a browser the vault runs inside the WASM ClientDb, because that *is* the
// local database there. These apps have no ClientDb: the embedded server
// already persists everything, and running an OPFS copy alongside would mean
// two databases holding the same drive. So the same `atomic_lib::vault`
// functions run natively against the node's own store, and this file is only
// the shape that lets `backupDrive` / `restoreDrive` call them without knowing
// which one they got.
//
// Only sealing lives on the other side of this. The network half — presigned
// URLs, uploads, the agent-signed proof — stays in `vault.ts`, where the
// agent's key already is. See `desktop/src/lib.rs`.
import { decodeB64, encodeB64 } from '@tomic/lib';
import { invoke } from '@tauri-apps/api/core';
import type {
  RestoreOutcome,
  SegmentKind,
  VaultBlobPlan,
  VaultBlobRestoreResult,
  VaultCapableDb,
} from './vault';

/**
 * Bytes cross the IPC boundary base64-encoded rather than as arrays.
 *
 * A `Uint8Array` does not survive the trip as itself — it arrives as a plain
 * number array, and `serde` on the other side takes it as one. That is
 * precisely how a stringified byte array once ended up stored in every vault
 * object, uploaded and confirmed, unreadable. A string has one obvious
 * meaning on both sides.
 */
type SealedObject = { objectKey: string; sealed: string };

export const nodeVault = {
  async vaultExport(
    driveSubject,
    key,
    keyEpoch,
    drivePseudonym,
    devicePubkey,
    segment,
    checkpointN,
    driveHasCheckpoint,
    observedLanes,
    currentStateOnly,
  ) {
    const result = await invoke<
      | (Omit<SealedObject, 'objectKey'> & {
          objectKey: string;
          kind: SegmentKind;
          resources: number;
          unchanged: number;
          tombstones: number;
          coverage: Record<string, number>;
          contains?: number[];
        })
      | null
    >('vault_export', {
      driveSubject,
      key: encodeB64(key),
      keyEpoch,
      drivePseudonym,
      devicePubkey,
      segment,
      checkpointN,
      driveHasCheckpoint,
      observedLanes,
      currentStateOnly: currentStateOnly ?? false,
    });

    // Null is a real answer, not a failure: nothing has changed since this
    // lane's cursor, so there is nothing to upload.
    if (!result) return null;

    return {
      objectKey: result.objectKey,
      sealed: decodeB64(result.sealed),
      kind: result.kind,
      resources: result.resources,
      unchanged: result.unchanged,
      tombstones: result.tombstones,
      coverage: result.coverage,
      contains: result.contains ?? [],
    };
  },

  async vaultImport(
    key,
    keyEpoch,
    drivePseudonym,
    devicePubkey,
    objects,
    driveSubject,
  ): Promise<RestoreOutcome> {
    return invoke<RestoreOutcome>('vault_import', {
      key: encodeB64(key),
      keyEpoch,
      drivePseudonym,
      devicePubkey,
      // The import leaves out what is not in this drive.
      driveSubject,
      // The importer plans its own order from the newest checkpoint's coverage
      // and observed maps, so this list is what the vault holds rather than a
      // sequence to apply verbatim. See `plan_restore` in the Rust side.
      objects: objects.map(
        (o): SealedObject => ({
          objectKey: o.objectKey,
          sealed: encodeB64(o.sealed),
        }),
      ),
    });
  },

  vaultLane(drivePseudonym, laneHeads) {
    return invoke<{ lane: string; segment: number }>('vault_lane', {
      drivePseudonym,
      laneHeads,
    });
  },

  vaultPullPlan(
    drivePseudonym,
    devicePubkey,
    laneHeads,
    objectKeys,
    publishedCheckpoint,
    unsupersededCheckpoints,
  ) {
    return invoke<{
      behind: boolean;
      objects: string[];
      anchor: string | null;
    }>('vault_pull_plan', {
      drivePseudonym,
      devicePubkey,
      laneHeads,
      objectKeys,
      publishedCheckpoint,
      unsupersededCheckpoints,
    });
  },

  vaultFileHashes(driveSubject) {
    return invoke<string[]>('vault_file_hashes', { driveSubject });
  },

  async vaultFileChunks(driveSubject) {
    return new Map(
      Object.entries(
        await invoke<Record<string, string[]>>('vault_file_chunks', {
          driveSubject,
        }),
      ),
    );
  },

  vaultBlobPresent(hash) {
    return invoke<boolean>('vault_blob_present', { hash });
  },

  vaultBlobOpen(hash, key, keyEpoch) {
    return invoke<VaultBlobPlan>('vault_blob_open', {
      hash,
      key: encodeB64(key),
      keyEpoch,
    });
  },

  async vaultBlobChunk(hash, key, keyEpoch, index) {
    return decodeB64(
      await invoke<string>('vault_blob_chunk', {
        hash,
        key: encodeB64(key),
        keyEpoch,
        index,
      }),
    );
  },

  vaultBlobClose() {
    return invoke<void>('vault_blob_close');
  },

  vaultBlobRestore(key, keyEpoch, blobId, chunks, wanted) {
    return invoke<VaultBlobRestoreResult>('vault_blob_restore', {
      key: encodeB64(key),
      keyEpoch,
      blobId,
      chunks: chunks.map(encodeB64),
      wanted,
    });
  },

  async vaultCommitSegment(drivePseudonym, devicePubkey, segment) {
    await invoke('vault_commit_segment', {
      drivePseudonym,
      devicePubkey,
      segment,
    });
  },
} satisfies VaultCapableDb;
