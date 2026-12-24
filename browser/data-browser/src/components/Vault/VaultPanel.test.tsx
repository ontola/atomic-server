// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import type { UseVaultBackup } from '../../helpers/managed/useVaultBackup';
import { DropdownContainer } from '@tomic/ui/components/Dropdown/DropdownContainer';
import { VaultPanel } from './VaultPanel';
import { buildTheme } from '../../styling';

const theme = buildTheme(false, '#1b50d8');
const GB = 1024 ** 3;
const QUOTA = 50 * GB;

function vaultWith(usedBytes: number): UseVaultBackup {
  return {
    status: {
      state: 'on',
      enrollment: {
        status: 'active',
        used_bytes: usedBytes,
        quota_bytes: QUOTA,
        drive_pseudonym: 'p',
        last_backup_at: null,
      },
      details: { confirmed_objects: 10234 },
    },
    busy: false,
    error: null,
    enable: vi.fn(),
    disable: vi.fn(),
    backupNow: vi.fn(),
    restore: vi.fn(),
    downloadBackup: vi.fn(async () => 'saved'),
    restoreFromFile: vi.fn(async () => ({})),
    restoreProgress: null,
    refresh: vi.fn(),
  } as unknown as UseVaultBackup;
}

const show = (
  usedBytes: number,
  included: boolean,
  vault = vaultWith(usedBytes),
) =>
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <VaultPanel vault={vault} included={included} />
      </DropdownContainer>
    </ThemeProvider>,
  );

/** Everything but "Back up now" sits in the menu. */
const choose = (id: string, label?: string) => {
  fireEvent.click(screen.getByTestId('vault-more-options'));
  const item = screen.getByTestId(`menu-item-${id}`);
  if (label) expect(item.textContent).toBe(label);
  fireEvent.click(item);
};

afterEach(cleanup);

it('keeps only the backup itself in view and the rest in one menu', () => {
  show(1000, false);

  expect(screen.getAllByRole('button').map(b => b.textContent?.trim())).toEqual(
    ['Back up now', 'More options'],
  );
  fireEvent.click(screen.getByTestId('vault-more-options'));
  expect(
    screen.getAllByRole('menuitem', { hidden: true }).map(i => i.textContent),
  ).toEqual([
    'Restore an earlier version…',
    'Save backup as a file…',
    'Restore from a backup file…',
    'Manage storage…',
    'Turn off and delete backups…',
  ]);
});

it('does not call saving a file a restore', async () => {
  let finish: (v: 'saved') => void = () => undefined;
  const vault = {
    ...vaultWith(1000),
    restoreProgress: 0.4,
    downloadBackup: vi.fn(
      () =>
        new Promise<'saved'>(resolve => {
          finish = resolve;
        }),
    ),
  };
  show(1000, false, vault);

  expect(screen.getByTestId('vault-restore-progress').textContent).toBe(
    'Restoring… 40%',
  );
  choose('vault-download');
  expect(screen.getByTestId('vault-restore-progress').textContent).toBe(
    'Saving the backup file… 40%',
  );
  finish('saved');
  await waitFor(() => expect(screen.getByTestId('vault-notice')).toBeTruthy());
});

it('shows no bar or quota when included in Cloud Server', () => {
  show(545 * 1024 ** 2, true);

  expect(screen.queryByRole('progressbar')).toBeNull();
  const text = screen.getByTestId('usage-meter-text').textContent ?? '';
  expect(text).toContain('10234 objects');
  expect(text).toContain('backed up');
  expect(text).not.toContain(' of ');
  expect(screen.getByTestId('vault-included-note')).toBeTruthy();
});

it('shows the bar and quota when the vault is the only service', () => {
  show(545 * 1024 ** 2, false);

  expect(screen.getByRole('progressbar')).toBeTruthy();
  expect(screen.getByTestId('usage-meter-text').textContent).toContain(' of ');
  expect(screen.queryByTestId('vault-included-note')).toBeNull();
});

it('brings the bar back when included but nearly full', () => {
  show(Math.round(QUOTA * 0.95), true);

  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(
    '95',
  );
  expect(screen.getByTestId('usage-meter-text').textContent).toContain(' of ');
  expect(screen.queryByTestId('vault-included-note')).toBeNull();
});

it('downloads the backup and says so', async () => {
  const vault = vaultWith(1000);
  show(1000, false, vault);

  choose('vault-download');

  await waitFor(() =>
    expect(screen.getByTestId('vault-notice').textContent).toContain('saved'),
  );
  expect(vault.downloadBackup).toHaveBeenCalled();
});

it('restores from a picked file and clears the input', async () => {
  const vault = vaultWith(1000);
  const onRestored = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <VaultPanel vault={vault} onRestored={onRestored} />
      </DropdownContainer>
    </ThemeProvider>,
  );
  const input = screen.getByTestId('vault-file-input') as HTMLInputElement;
  const file = new File([new Uint8Array([1])], 'x.atomic-vault');

  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => expect(onRestored).toHaveBeenCalled());
  expect(vault.restoreFromFile).toHaveBeenCalledWith(file);
});

it('says files are included, encrypted on the device and counted per backup', () => {
  show(1000, false);

  const note = screen.getByTestId('vault-files-note').textContent ?? '';
  expect(note).toContain('Files are included');
  expect(note).toContain('encrypted on this device like everything else');
  expect(note).toContain("count toward this backup's Cloud Vault storage");
  // The old, shared-store wording must not come back.
  expect(note).not.toContain('not end-to-end encrypted');
  expect(note).not.toContain('can read');
});

it('does not reload over a restore that left files behind', async () => {
  const vault = vaultWith(1000);
  vault.restore = vi.fn(async () => ({
    packsRead: 1,
    resourcesRestored: 3,
    tombstonesApplied: 0,
    objectsSkipped: 0,
    objectsUnreadable: 0,
    blobs: { restored: 1, present: 0, missing: 2, unreadable: 1 },
  }));
  const onRestored = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <VaultPanel vault={vault} onRestored={onRestored} />
      </DropdownContainer>
    </ThemeProvider>,
  );

  choose('vault-restore');

  await waitFor(() =>
    expect(screen.getByTestId('vault-notice').textContent).toContain(
      '2 files are not in the backup, 1 file could not be read',
    ),
  );
  expect(onRestored).not.toHaveBeenCalled();
});

it('reloads after a restore that brought everything back', async () => {
  const vault = vaultWith(1000);
  vault.restore = vi.fn(async () => ({
    packsRead: 1,
    resourcesRestored: 3,
    tombstonesApplied: 0,
    objectsSkipped: 0,
    objectsUnreadable: 0,
    blobs: { restored: 2, present: 1, missing: 0, unreadable: 0 },
  }));
  const onRestored = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <VaultPanel vault={vault} onRestored={onRestored} />
      </DropdownContainer>
    </ThemeProvider>,
  );

  choose('vault-restore');

  await waitFor(() => expect(onRestored).toHaveBeenCalled());
});

/**
 * Cloud Vault is on and the drive is too large to store: the row must not say
 * "Backed up" or "Nothing backed up yet" in the tone of a healthy backup.
 */
it('says the drive is not backed up when it is too large to store', () => {
  const MB = 1024 ** 2;
  const vault = vaultWith(0);
  (vault.status as { details: { confirmed_objects: number } }).details = {
    confirmed_objects: 0,
  };
  show(0, false, {
    ...vault,
    problem: {
      kind: 'too-large',
      bytes: 80 * MB,
      limitBytes: 64 * MB,
      nothingStored: true,
    },
  });

  expect(screen.queryByTestId('vault-summary')).toBeNull();
  expect(screen.getByTestId('vault-too-large').textContent).toBe(
    'This drive is not backed up. It needs 80\u00a0MB, and Cloud Vault stores at most 64\u00a0MB in one backup.',
  );
});

it('says new changes are not backed up when an older copy is stored', () => {
  const MB = 1024 ** 2;
  show(5 * MB, false, {
    ...vaultWith(5 * MB),
    problem: {
      kind: 'too-large',
      bytes: 70 * MB,
      limitBytes: 64 * MB,
      nothingStored: false,
    },
  });

  expect(screen.queryByTestId('vault-summary')).toBeNull();
  expect(screen.getByTestId('vault-too-large').textContent).toBe(
    'New changes are not being backed up. They need 70\u00a0MB, and Cloud Vault stores at most 64\u00a0MB in one backup.',
  );
});

it('shows the usual summary without a problem', () => {
  show(5 * 1024 ** 2, false);

  expect(screen.queryByTestId('vault-too-large')).toBeNull();
  expect(screen.getByTestId('vault-summary')).toBeTruthy();
});

/** #2558: a failed pass must not read as a healthy or a merely pending one. */
it('says the last attempt failed, next to when the last backup was made', () => {
  const vault = vaultWith(1000);
  const enrollment = (
    vault.status as { enrollment: { last_backup_at: number | null } }
  ).enrollment;
  enrollment.last_backup_at = Date.now() / 1000 - 3 * 3600;
  show(1000, false, { ...vault, problem: { kind: 'failed' } });

  expect(screen.getByTestId('vault-failed').textContent).toContain('failed');
  expect(screen.getByTestId('vault-summary').textContent).toContain(
    'hours ago',
  );
});

it('keeps the time of the last backup when "Back up now" fails', () => {
  show(1000, false, { ...vaultWith(1000), error: 'storage down' });

  expect(screen.getByTestId('vault-error').textContent).toBe('storage down');
  expect(screen.getByTestId('vault-summary')).toBeTruthy();
});

it('says so when turning the backup on by itself failed', () => {
  show(0, false, {
    ...vaultWith(0),
    status: { state: 'off' },
    problem: { kind: 'failed' },
  });

  expect(screen.getByTestId('vault-failed')).toBeTruthy();
  expect(screen.getByTestId('vault-enable')).toBeTruthy();
});

it('offers to recover missing files, and says what could not be', async () => {
  const vault = {
    ...vaultWith(1000),
    missingFiles: 3,
    repairFiles: vi.fn(async () => ({ recovered: 2, missing: 1 })),
  };
  show(1000, false, vault);

  expect(screen.getByTestId('vault-missing-files').textContent).toContain(
    'The contents of 3 files are missing on this device.',
  );
  fireEvent.click(screen.getByTestId('vault-repair-files'));

  await waitFor(() =>
    expect(screen.getByTestId('vault-notice').textContent).toBe(
      '2 files recovered, 1 file could not be recovered.',
    ),
  );
  expect(vault.restore).not.toHaveBeenCalled();
});

it('merges the current backup on a native node without requesting a rollback snapshot', async () => {
  const vault = vaultWith(1000);
  const network = vi
    .fn()
    .mockRejectedValue(new Error('Unexpected snapshot request'));
  vi.stubGlobal('fetch', network);

  try {
    render(
      <ThemeProvider theme={theme}>
        <DropdownContainer>
          <VaultPanel vault={vault} mergeOnly />
        </DropdownContainer>
      </ThemeProvider>,
    );
    choose('vault-restore', 'Get changes from the backup');
    await waitFor(() => expect(vault.restore).toHaveBeenCalledWith(undefined));
    expect(network).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])(
  'warns before deleting every cloud backup (confirm %s)',
  confirmed => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(confirmed);
    const vault = vaultWith(1000);
    show(1000, false, vault);
    choose('vault-disable');
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('permanently delete'),
    );
    expect(vault.disable).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    confirm.mockRestore();
  },
);

it.each([
  [false, null, 'Waiting for the first backup'],
  [true, 123, 'paused'],
  [false, 123, 'backed up by Ava'],
] as const)(
  'shows a shared Vault according to receipts and suspension',
  (suspended, lastBackupAt, text) => {
    const vault = vaultWith(0);
    vault.status = {
      state: 'other',
      suspended,
      lastBackupAt,
      backedUpBy: 'Ava',
    };
    show(0, false, vault);
    expect(screen.getByTestId('vault-managed-elsewhere').textContent).toContain(
      text,
    );
  },
);
