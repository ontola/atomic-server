// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useVaultBackup } from './useVaultBackup';
import {
  followRestoredFiles,
  isBackedUpInVault,
  onVaultChanged,
} from './vaultAutoBackup';
import * as vault from './vault';
import * as session from './session';

/** #2558: the sidebar's "No confirmed backup" listens to this. */
it('says so when a backup made by hand succeeded', async () => {
  vi.spyOn(session, 'getManagedAccount').mockResolvedValue({
    email: 'audit@example.test',
  } as never);
  vi.spyOn(vault, 'listVaultDrives').mockResolvedValue([
    {
      id: '1',
      drive_subject: 'atomic:manual',
      drive_pseudonym: 'manual',
      status: 'active',
      used_bytes: 0,
      quota_bytes: 2,
      last_backup_at: null,
    },
  ]);
  vi.spyOn(vault, 'getVaultState').mockResolvedValue({} as never);
  vi.spyOn(vault, 'agentVaultProof').mockResolvedValue(new Uint8Array([9]));
  vi.spyOn(vault, 'recoverDriveKey').mockResolvedValue({
    driveKey: new Uint8Array([1]),
    keyEpoch: 1,
  });
  vi.spyOn(vault, 'runVaultBackup').mockResolvedValue({
    status: 'backed-up',
  } as never);
  const heard = vi.fn();
  const off = onVaultChanged(heard);
  const props = {
    db: {} as vault.VaultCapableDb,
    keys: {} as vault.VaultKeyOps,
    driveSubject: 'atomic:manual',
    agentSubject: 'atomic:agent:test',
    signer: {} as vault.VaultProofSigner,
    proofMessage: new Uint8Array([2]),
    devicePubkey: 'device',
  };
  const hook = renderHook(() => useVaultBackup(props));
  await waitFor(() => expect(hook.result.current.status.state).toBe('on'));

  await act(async () => {
    await hook.result.current.backupNow();
  });

  expect(heard).toHaveBeenCalledWith('atomic:manual');
  expect(isBackedUpInVault('atomic:manual')).toBe(true);
  off();
  hook.unmount();
  vi.restoreAllMocks();
});

/** #2579: on a drive a server hosts, a file not being here is normal. */
it.each([
  [true, 1],
  [false, 0],
])(
  'counts missing files of a drive only when no server has them (%s)',
  async (unhosted, expected) => {
    vi.spyOn(session, 'getManagedAccount').mockResolvedValue({
      email: 'audit@example.test',
    } as never);
    vi.spyOn(vault, 'listVaultDrives').mockResolvedValue([
      {
        drive_subject: 'atomic:files',
        drive_pseudonym: 'files',
        status: 'active',
      },
    ] as never);
    vi.spyOn(vault, 'getVaultState').mockImplementation(
      async () => ({ confirmed_objects: 2 }) as never,
    );
    // The missing one lacks two chunks, and is one file to the person.
    const referenced: [string, string[]][] = [
      ['aa', []],
      ['bb', ['b1', 'b2', 'aa']],
    ];
    const vaultFileChunks = vi.fn(async () => new Map(referenced));
    const props = {
      db: {
        vaultFileChunks,
        vaultBlobPresent: async (hash: string) => hash === 'aa',
      } as unknown as vault.VaultCapableDb,
      store: {
        getClientDb: () => ({}),
        isUnhostedDrive: () => unhosted,
      } as never,
      keys: {} as vault.VaultKeyOps,
      driveSubject: 'atomic:files',
      agentSubject: 'atomic:agent:test',
      signer: {} as vault.VaultProofSigner,
      proofMessage: new Uint8Array([2]),
      devicePubkey: 'device',
    };
    const hook = renderHook(() => useVaultBackup(props));
    await waitFor(() => expect(hook.result.current.status.state).toBe('on'));
    await act(async () => {});

    expect(hook.result.current.missingFiles).toBe(expected);

    // A pull brought in another one; the number of stored objects is the same.
    vaultFileChunks.mockResolvedValue(new Map([...referenced, ['cc', []]]));
    await act(async () => {
      await hook.result.current.refresh();
    });
    expect(hook.result.current.missingFiles).toBe(expected * 2);

    // After a restore they come in by themselves: not missing meanwhile.
    const files = Promise.withResolvers<undefined>();
    followRestoredFiles('atomic:files', 'atomic:agent:test', files.promise);
    await act(async () => {
      await hook.result.current.refresh();
    });
    expect(hook.result.current.missingFiles).toBe(0);
    files.resolve(undefined);
    await waitFor(() =>
      expect(hook.result.current.missingFiles).toBe(expected * 2),
    );
    hook.unmount();
    vi.restoreAllMocks();
  },
);

it('refreshes rotated keys and keeps Vault actions scoped to the selected drive', async () => {
  const key = new Uint8Array([1]);
  const rotatedKey = new Uint8Array([2]);
  const secondKey = new Uint8Array([3]);
  const enrollment = (subject: string, pseudonym: string, epoch: number) => ({
    id: pseudonym,
    drive_subject: subject,
    drive_pseudonym: pseudonym,
    status: 'active',
    used_bytes: 1,
    quota_bytes: 2,
    last_backup_at: 1,
    key_epoch: epoch,
  });
  let epoch = 1;
  vi.spyOn(session, 'getManagedAccount').mockResolvedValue({
    email: 'audit@example.test',
  } as never);
  vi.spyOn(vault, 'listVaultDrives').mockImplementation(async () => [
    enrollment('atomic:first', 'first', epoch),
    enrollment('atomic:second', 'second', 1),
  ]);
  vi.spyOn(vault, 'getVaultState').mockResolvedValue({} as never);
  vi.spyOn(vault, 'agentVaultProof').mockResolvedValue(new Uint8Array([9]));
  const recover = vi
    .spyOn(vault, 'recoverDriveKey')
    .mockImplementation(async ({ drivePseudonym }) =>
      drivePseudonym === 'second'
        ? { driveKey: secondKey, keyEpoch: 1 }
        : { driveKey: epoch === 2 ? rotatedKey : key, keyEpoch: epoch },
    );
  const restore = vi.spyOn(vault, 'restoreDrive').mockResolvedValue({
    packsRead: 1,
    objectsSkipped: 0,
    objectsUnreadable: 0,
    resourcesRestored: 1,
    tombstonesApplied: 0,
  });
  const props = {
    db: {} as vault.VaultCapableDb,
    keys: {} as vault.VaultKeyOps,
    agentSubject: 'atomic:agent:test',
    signer: {} as vault.VaultProofSigner,
    proofMessage: new Uint8Array([2]),
  };
  const hook = renderHook(
    ({ driveSubject }) => useVaultBackup({ ...props, driveSubject }),
    { initialProps: { driveSubject: 'atomic:first' } },
  );
  await waitFor(() =>
    expect(hook.result.current.status).toMatchObject({
      enrollment: { drive_pseudonym: 'first' },
    }),
  );
  await act(async () => {
    await hook.result.current.restore();
  });
  epoch = 2;
  await act(async () => {
    await hook.result.current.refresh();
  });
  await act(async () => {
    await hook.result.current.restore();
  });
  expect(restore).toHaveBeenLastCalledWith(
    expect.objectContaining({
      drivePseudonym: 'first',
      driveKey: rotatedKey,
      keyEpoch: 2,
    }),
  );

  const disable = vi.spyOn(vault, 'disableVault').mockResolvedValue(undefined);
  const oldDisable = hook.result.current.disable;
  const pending = Promise.withResolvers<vault.VaultEnrollment[]>();
  vi.mocked(vault.listVaultDrives).mockImplementation(() => pending.promise);
  hook.rerender({ driveSubject: 'atomic:second' });
  expect(hook.result.current.status.state).toBe('loading');
  await act(async () => {
    await oldDisable();
    await hook.result.current.disable();
  });
  expect(disable).not.toHaveBeenCalled();
  pending.resolve([enrollment('atomic:second', 'second', 1)]);
  await waitFor(() =>
    expect(hook.result.current.status).toMatchObject({
      enrollment: { drive_pseudonym: 'second' },
    }),
  );
  await act(async () => {
    await hook.result.current.restore();
  });
  expect(restore).toHaveBeenLastCalledWith(
    expect.objectContaining({ drivePseudonym: 'second', driveKey: secondKey }),
  );
  expect(recover).toHaveBeenCalledTimes(3);
});
