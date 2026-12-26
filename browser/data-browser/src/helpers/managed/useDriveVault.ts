import { driveDisplayMetadata } from './driveDisplayMetadata';
import { useCallback, useEffect, useState } from 'react';
import { pageDatabaseOf, useStore, type Store } from '@tomic/react';
import {
  embeddedNodeHasDrive,
  keepUnhostedRestoreLocal,
  reopenRestoredDrive,
} from '../driveData';
import { loadVaultKeyOps } from './vaultKeyOps';
import type { VaultKeyOps } from './vault';
import { nodeVault } from './nodeVault';
import { isRunningInTauri } from '../tauri';
import { startDriveTransfer } from '../driveTransfers';
import { useVaultBackup, type UseVaultBackup } from './useVaultBackup';

/** Runs a restore; the drive counts as still being fetched until it is done. */
async function asTransfer<T>(
  store: Store,
  drive: string | null,
  run: () => Promise<T | null>,
): Promise<T | null> {
  const finish = drive
    ? startDriveTransfer(store.getAgent()?.subject, drive)
    : undefined;

  let outcome: T | null = null;

  try {
    outcome = await run();

    return outcome;
  } finally {
    // `null` is a failure, which the screen that started it shows.
    finish?.(outcome !== null);
  }
}

/**
 * Cloud Vault for one drive, with its prerequisites resolved.
 *
 * {@link useVaultBackup} takes the key ops, the agent and the proof message as
 * inputs; getting them involves the wasm bundle and the store's agent. That
 * assembly is the same everywhere
 * the vault is offered, and duplicating it is how two screens end up disagreeing
 * about whether a vault exists — so it lives here once.
 *
 * Every input is allowed to be missing. A server that serves no wasm bundle, a
 * signed-out store, a drive that hasn't resolved yet: all of them leave the
 * returned status at `loading`/`unavailable`, which callers render as nothing
 * rather than as an offer that cannot work.
 */
export function useDriveVault(driveSubject: string | null): UseVaultBackup {
  const store = useStore();
  const [keys, setKeys] = useState<VaultKeyOps | null>(null);
  const [proofMessage, setProofMessage] = useState<Uint8Array | null>(null);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const loaded = await loadVaultKeyOps();

        if (cancelled) return;

        setKeys(loaded);
        setProofMessage(loaded.proofMessage);
      } catch {
        // No wasm bundle (a server that doesn't serve one, an old build).
        // Leaving these null keeps the vault reported as unavailable.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const agent = store.getAgent();

  const getDisplayMetadata = useCallback(
    () =>
      driveSubject
        ? driveDisplayMetadata(store, driveSubject)
        : Promise.resolve({}),
    [store, driveSubject],
  );

  const checkDriveReadable = useCallback(
    (drive: string) => embeddedNodeHasDrive(store, drive),
    [store],
  );

  const vault = useVaultBackup({
    store,
    getDisplayMetadata,
    // Whichever local store this build actually keeps the drive in. A browser
    // has the ClientDb; the desktop and Android apps have the embedded node and
    // deliberately no ClientDb, since a second copy of the same drive is the
    // thing that arrangement exists to avoid. Both reach the same Rust.
    db: isRunningInTauri() ? nodeVault : (pageDatabaseOf(store) ?? null),
    keys,
    driveSubject,
    agentSubject: agent?.subject ?? null,
    // The agent signs; its key is never read here. That is what keeps
    // hardware-backed and non-extractable keys possible.
    signer: agent ?? null,
    proofMessage,
    // The node's db cannot read a resource back, so the restore asks the node
    // over HTTP whether the drive loads. `reopenRestoredDrive` below then
    // reloads the store's copy.
    driveReadable: isRunningInTauri() ? checkDriveReadable : undefined,
  });

  // A restore writes to the local database, which the store does not watch.
  // Three screens offer the restore; one of them used to refetch the drive
  // afterwards and the other two navigated straight into the cached "could
  // not open" that had brought the user there. Done here, so an offer cannot
  // forget.
  const { restore: importFromVault } = vault;
  const restore = useCallback(
    (snapshotId?: string, options?: Parameters<typeof importFromVault>[1]) =>
      asTransfer(store, driveSubject, async () => {
        const outcome = await importFromVault(snapshotId, options);

        // A snapshot restore edits resources the store already holds. Only what
        // it had to import from the vault needs the store to look again.
        if (outcome && driveSubject && (!snapshotId || outcome.packsRead > 0)) {
          if (outcome.resourcesRestored > 0) {
            await keepUnhostedRestoreLocal(store, driveSubject);
          }

          await reopenRestoredDrive(store, driveSubject);
        }

        return outcome;
      }),
    [importFromVault, driveSubject, store],
  );

  const { restoreFromFile: importFromFile } = vault;
  const restoreFromFile = useCallback(
    (file: File) =>
      asTransfer(store, driveSubject, async () => {
        const outcome = await importFromFile(file);

        if (outcome && driveSubject) {
          await reopenRestoredDrive(store, driveSubject);
        }

        return outcome;
      }),
    [importFromFile, driveSubject, store],
  );

  return { ...vault, restore, restoreFromFile };
}
