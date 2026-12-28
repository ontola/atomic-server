import { useEffect } from 'react';
import { useDrive, useResource, useStore } from '@tomic/react';
import { driveHasServer } from '../helpers/driveData';

/**
 * Keeps an open page of another drive than the selected one live (#3357).
 *
 * The socket pushes the selected drive only, so a page opened from another
 * drive, without Set Drive, missed every change: its own, its children's and
 * the comments in its Comments panel, which are ChatLog pages in the drive's
 * Comments folder. While the page is open its drive is held live, like the
 * private drive (`usePrivateDriveSync`), and the page itself too: a page
 * shared out of a drive its reader cannot read is never subscribed through
 * that drive. Both are let go when the page closes or its drive is selected.
 *
 * A drive no server hosts has nothing to subscribe to.
 *
 * @param subject The open page.
 * @param drive The drive the page belongs to, undefined while unknown.
 */
export function useLiveOutsideSelectedDrive(
  subject: string | undefined,
  drive: string | undefined,
): void {
  const store = useStore();
  const [selected] = useDrive();
  const outside =
    !!subject &&
    !!drive &&
    (!selected ||
      store.normalizeSubject(drive) !== store.normalizeSubject(selected)) &&
    driveHasServer(store, drive);
  // The socket holds a SUB until what it names is known to be readable, so
  // load the drive.
  useResource(outside ? drive : undefined);

  useEffect(() => {
    if (!outside || !subject || !drive) return;
    const letGoOfDrive = store.subscribeLive(drive);
    const letGoOfPage = store.subscribeLive(subject);

    return () => {
      letGoOfPage();
      letGoOfDrive();
    };
  }, [store, outside, drive, subject]);
}
