import toast from 'react-hot-toast';

/** What a restore left behind: edits of documents, or the contents of files. */
export type IncompleteRestorePart = 'history' | 'files';

export function incompleteRestoreMessage(part: IncompleteRestorePart): string {
  return part === 'files'
    ? 'Some files could not be restored. Nothing was removed from your backup, and restoring again is safe.'
    : 'Part of the history of your documents could not be restored. Nothing was removed from your backup, and restoring again is safe.';
}

/**
 * Say that a restore from Cloud Vault opened the drive but is not complete.
 * Stays until it is closed; one message per part, however many drives.
 */
export function reportIncompleteRestore(part: IncompleteRestorePart): void {
  toast.error(incompleteRestoreMessage(part), {
    id: /* @wc-ignore */ `incomplete-restore-${part}`,
    duration: Infinity,
  });
}
