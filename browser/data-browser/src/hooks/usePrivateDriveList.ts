import { useArray, useResourceSnapshot, useStore } from '@tomic/react';
import { useCallback } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { usePrivateDrive } from './usePrivateDrive';

const arrayOpts = { commit: true } as const;

/**
 * Read + write a ResourceArray that lives on the user's PRIVATE DRIVE — the
 * per-user "home index". The curated lists (`drives`, `sharedWithMe`,
 * `favorites`) are stored here rather than on the Agent identity resource:
 * they are user-owned indexes of global-subject pointers, and the private
 * drive is the one space the user owns and syncs everywhere. The targets they
 * point at may live on any drive/server and are resolved per-pointer.
 *
 * The list loads in two steps, resolving the private drive and reading its
 * array. Without a private drive (signed out or not yet provisioned), the list
 * is empty and add/remove surface an error.
 */
export function usePrivateDriveList(
  property: string,
): [
  list: string[],
  add: (subject: string) => void,
  remove: (subjects: string | string[]) => void,
  status: { privateDrive?: string; loading: boolean },
] {
  const store = useStore();
  const { privateDrive, loading: resolving } = usePrivateDrive();
  const {
    resource: driveResource,
    loading,
    error,
  } = useResourceSnapshot(privateDrive);
  const [list, setList] = useArray(driveResource, property, arrayOpts);

  const persist = useCallback(
    (next: string[]) => {
      if (!privateDrive) {
        store.notifyError(
          new Error(
            'Could not update your list: no personal drive is set up for this account yet.',
          ),
        );

        return;
      }

      // Surface write failures (e.g. the server rejecting the commit, or
      // missing write access) instead of letting the rejected promise vanish.
      void setList(next)
        .then(() => driveResource.stable.save())
        .catch(e => store.notifyError(e));
    },
    [privateDrive, setList, driveResource.stable, store],
  );

  const add = useCallback(
    (subject: string) => {
      const key = canonicalizeScheme(subject);

      if (list.some(item => canonicalizeScheme(item) === key)) {
        return;
      }

      persist([...list, subject]);
    },
    [list, persist],
  );

  const remove = useCallback(
    // Several go in one write: each call starts from the list of this render,
    // so of a loop of calls only the last would stick.
    (subjects: string | string[]) => {
      const keys = new Set([subjects].flat().map(canonicalizeScheme));
      const next = list.filter(item => !keys.has(canonicalizeScheme(item)));

      if (next.length !== list.length) persist(next);
    },
    [list, persist],
  );

  return [
    privateDrive ? list : [],
    add,
    remove,
    {
      privateDrive,
      loading: resolving || (!!privateDrive && loading && !error),
    },
  ];
}
