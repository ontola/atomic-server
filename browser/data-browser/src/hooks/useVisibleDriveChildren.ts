import {
  ai,
  CollectionBuilder,
  core,
  dataBrowser,
  notifications,
  server,
  useChildren,
  useResource,
  useResources,
  useStore,
  useString,
} from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { useEffect, useMemo, useState } from 'react';
import { useAppIdentitiesFolder } from './useAppIdentitiesFolder';
import {
  isDuplicateStandardLocation,
  isHiddenFromChildLists,
  isStandardNamedFolder,
} from '../helpers/hiddenFromChildLists';
import { useSyncableSetupSubjects } from '@chunks/PluginRuns/useSyncableSetupSubjects';

/**
 * The children of a drive minus its schema plumbing, shared by the sidebar and
 * the drive page so both show the same set.
 *
 * Hidden: the default ontology (auto-created by `createDrive`, so users aren't
 * confronted with an "Ontology" they never made; it stays reachable via Drive
 * settings and class/property links), the Comments folder (comments are reached
 * through the Comments panel), the AI Chats folder (chats re-open through the AI
 * sidebar) the Inbox (opens from Notifications in the app menu) and the Trash folder
 * (reached from the account menu at the bottom of the sidebar) and the App identities folder (listed in Drive settings).
 * Ontologies the user creates themselves still show. AI chats are hidden by
 * class, and agent notes (a PlainText `about` an agent) are hidden too,
 * wherever they sit (the AI sidebar and the agent's page reach them), which
 * also covers legacy drives whose chats sit in a folder. Meetings show.
 *
 * `subjects` is the filtered list; `allSubjects` is what `useChildren`
 * returned, so callers can tell "nothing" from "only hidden resources".
 */
export function useVisibleDriveChildren(
  drive: string,
  options?: { limit?: number },
) {
  const {
    subjects: allSubjects,
    loading,
    total,
  } = useChildren(drive, {
    ...options,
    drive,
  });
  const hidden = useHiddenDriveSubjects(drive);
  const children = useResources(allSubjects);
  const emptyFolders = useEmptyFolders(
    drive,
    allSubjects.filter(subject => {
      const child = children.get(subject);

      return (
        !hidden.has(canonicalizeScheme(subject)) &&
        !!child &&
        isStandardNamedFolder(child)
      );
    }),
  );
  const subjects = useMemo(
    () =>
      allSubjects.filter(subject => {
        if (hidden.has(canonicalizeScheme(subject))) return false;

        const child = children.get(subject);

        return !(
          child &&
          (isHiddenFromChildLists(
            child.getClasses(),
            child.get(dataBrowser.properties.about) as string | undefined,
          ) ||
            isDuplicateStandardLocation(
              child,
              emptyFolders.has(subject) ? 0 : undefined,
            ))
        );
      }),
    [allSubjects, children, hidden, emptyFolders],
  );

  return { subjects, allSubjects, loading, total, hiddenSubjects: hidden };
}

/**
 * The standard locations a drive page leaves out (canonical subjects): the
 * default ontology, Comments folder, AI Chats folder, Inbox, Trash and the
 * app identities folder (listed in Drive settings).
 */
export function useHiddenDriveSubjects(drive: string): Set<string> {
  const setupSubjects = useSyncableSetupSubjects(drive);
  const driveResource = useResource(drive);
  const [defaultOntology] = useString(
    driveResource,
    server.properties.defaultOntology,
  );
  const [commentsFolder] = useString(
    driveResource,
    dataBrowser.properties.commentsFolder,
  );
  const [aiChatsFolder] = useString(driveResource, ai.properties.aiChatsFolder);
  const [inbox] = useString(driveResource, notifications.properties.inbox);
  const [trashFolder] = useString(
    driveResource,
    dataBrowser.properties.trashFolder,
  );
  const appIdentities = useAppIdentitiesFolder(drive);

  return useMemo(
    () =>
      new Set(
        [
          defaultOntology,
          commentsFolder,
          aiChatsFolder,
          inbox,
          trashFolder,
          appIdentities,
          ...setupSubjects,
        ]
          .filter((subject): subject is string => !!subject)
          .map(canonicalizeScheme),
      ),
    [
      defaultOntology,
      commentsFolder,
      aiChatsFolder,
      inbox,
      trashFolder,
      appIdentities,
      setupSubjects,
    ],
  );
}

/**
 * Which of these folders have no children. Candidates are rare (a standard
 * name that is not the drive's pointer), so one page-size-1 query each is
 * cheap. A folder is only in the set once its count is known to be zero.
 */
function useEmptyFolders(drive: string, folders: string[]): Set<string> {
  const store = useStore();
  const [empty, setEmpty] = useState<Set<string>>(new Set());
  const key = folders.join(' ');

  useEffect(() => {
    let cancelled = false;

    Promise.all(
      key
        .split(' ')
        .filter(Boolean)
        .map(async folder => {
          const collection = await new CollectionBuilder(store)
            .setDrive(drive)
            .setProperty(core.properties.parent)
            .setValue(folder)
            .setPageSize(1)
            .buildAndFetch();

          return collection.totalMembers === 0 ? folder : undefined;
        }),
    )
      .then(found => {
        if (!cancelled) setEmpty(new Set(found.filter(f => f !== undefined)));
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [drive, key, store]);

  return empty;
}
