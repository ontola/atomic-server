import {
  canonicalizeScheme,
  commits,
  core,
  dataBrowser,
  isCommitSubject,
  orderChildren,
  StoreEvents,
  type Resource,
} from '@tomic/lib';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCollection } from './useCollection.js';
import { useStore } from './hooks.js';

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((subject, i) => subject === b[i]);

function childOrderKey(resource: Resource) {
  const explicit = resource.get(dataBrowser.properties.sortOrder);

  return typeof explicit === 'number' ? explicit : resource.getCreatedAt();
}

/**
 * Returns the subjects of direct children of a resource.
 *
 * Server side, the live `parent=`/`sort_by=createdAt` Collection query
 * provides the candidate set (creation-time ordering). After that the
 * hook re-sorts client-side by the user-controllable
 * `dataBrowser.properties.sortOrder` (a fractional float written by
 * drag-and-drop). Resources without an explicit `sortOrder` fall back
 * to their `createdAt` timestamp as the implicit key — so a folder full
 * of legacy resources still displays in creation order, and a reorder
 * only needs to touch the single dragged resource (set its sortOrder to
 * the midpoint between its new neighbors).
 *
 * Pass `undefined` to disable fetching (e.g. for Tables/ChatRooms that show
 * children in their own UI).
 *
 * Pass `drive` when the parent belongs to a drive other than the active one.
 *
 * With `limit`, only the first `limit` children (in creation order) are read
 * and sorted. Keep `pageSize` fixed when increasing the limit so the collection
 * can reuse already loaded pages. Loading an entire large folder costs seconds.
 */
export function useChildren(
  parentSubject: string | undefined,
  {
    drive,
    limit,
    pageSize = limit ?? 500,
  }: {
    drive?: string;
    limit?: number;
    pageSize?: number;
  } = {},
): {
  subjects: string[];
  loading: boolean;
  /** Raw membership before removing duplicates, commits and destroyed children. */
  total: number;
  /** The current window has finished reading and there are more slots to read. */
  hasMore: boolean;
} {
  const store = useStore();
  const [subjects, setSubjects] = useState<string[]>([]);
  const [{ total, read }, setPage] = useState({ total: 0, read: 0 });
  const disabled = !parentSubject;
  const server = store.getServerUrl();
  const root = drive ?? store.getDrive();
  const agent = store.getAgent()?.subject;

  // Keep the sync state at the start of this query. A sync ending while a
  // stale first read is pending does not make that answer authoritative.
  const initialScope = () => ({
    agent,
    parentSubject,
    root,
    server,
    store,
    complete:
      !!root &&
      (store.hasCompletedDriveSyncFor(root) || store.isUnhostedDrive(root)),
  });
  const [scope, setScope] = useState(initialScope);

  if (
    scope.agent !== agent ||
    scope.parentSubject !== parentSubject ||
    scope.root !== root ||
    scope.server !== server ||
    scope.store !== store
  ) {
    setScope(initialScope());
    setSubjects([]);
    setPage({ total: 0, read: 0 });
  }

  const hasMembers = useRef(false);
  useLayoutEffect(() => {
    hasMembers.current = subjects.length > 0;
  }, [subjects]);

  // Re-reads done for the current scope. Not kept per run of the effect below:
  // a refresh hands out a new collection, which starts that effect again, and
  // an empty folder would then be asked about forever.
  const rereads = useRef({ scope, count: 0 });

  const { collection, ready } = useCollection(
    {
      property: core.properties.parent,
      // `Collection.fetchPage` short-circuits when value is undefined, so
      // disabled hooks never hit the server. No sentinel needed.
      value: parentSubject,
      drive,
      sort_by: commits.properties.createdAt,
      sort_desc: false,
    },
    {
      pageSize,
      // The sidebar needs each child's sort key and label. Ask for the
      // resources with the root page instead of fetching them one by one.
      includeNested:
        !!parentSubject &&
        !!root &&
        canonicalizeScheme(parentSubject) === canonicalizeScheme(root),
    },
  );

  // Pull candidate set + initial sort from the collection.
  useEffect(() => {
    if (disabled) return;

    // Cancellation flag prevents a slow extract run from
    // `setSubjects(...stale)` after a fresh one already landed. The
    // collection-invalidate path can trigger overlapping runs when the
    // user creates resources faster than `waitForReady` resolves, and
    // the late writer used to overwrite the new data with the old.
    // `useCollection` keeps the previous collection while a new query loads.
    // Wait for the collection for this parent and drive before reading it.
    if (
      !ready ||
      collection.value !== parentSubject ||
      (drive && collection.drive !== drive)
    )
      return;

    let cancelled = false;
    let loaded = false;
    let scheduled = false;
    let offConnected: (() => void) | undefined;
    // Membership and optimistic changes belong to useCollection. Only the
    // display order is local. Preserve query positions for ties and absent
    // keys, including after several drag-and-drop operations.
    const keys = new Map<string, number | undefined>();

    const publish = () => {
      scheduled = false;
      if (cancelled) return;
      const sorted = orderChildren(
        Array.from(keys, ([subject, key], index) => ({
          subject,
          key,
          index,
        })).filter(({ subject }) => !store.isDestroyed(subject)),
      );
      setSubjects(prev => (sameList(prev, sorted) ? prev : sorted));
    };

    const off = store.on(StoreEvents.ResourceUpdated, resource => {
      const subject = canonicalizeScheme(resource.subject);
      if (!keys.has(subject) || resource.loading || resource.error) return;
      const key = childOrderKey(resource);
      if (key === keys.get(subject)) return;
      keys.set(subject, key);
      if (!loaded || scheduled) return;
      scheduled = true;
      queueMicrotask(publish);
    });

    const extractMembers = async () => {
      // During a refresh a changed list can be read before the answer is in.
      // Waiting would hide an item moved here until a slow database answers.
      if (!collection.isFirstPageLoaded) await collection.waitForReady();
      if (cancelled) return;

      // Requests in the same page share one pending read.
      const memberCount =
        limit === undefined
          ? collection.totalMembers
          : Math.min(limit, collection.totalMembers);
      const resolved = await Promise.all(
        Array.from({ length: memberCount }, (_, i) =>
          collection.getMemberWithIndex(i),
        ),
      );
      if (cancelled) return;

      // A slot that comes back undefined means the cached page is older than
      // the member count it is being read against — `getMemberWithIndex` asks
      // page N for an index the server has since added and that page does not
      // hold. Accepting the short list silently loses a child forever (the
      // second device that unlocks a drive shows an empty sidebar until a
      // reload, `second-device-load.spec.ts`), so re-read the page instead.
      //
      // Only while this hook has never produced a list. Once children are on
      // screen, an undefined slot is far more likely to be one that just went
      // away — a delete leaves the count ahead of the page for a moment — and
      // re-fetching then pulls the deleted resource back into the store.
      //
      // An empty answer is read the same way: the first query of a drive can
      // be answered before its index has the children (the sidebar stayed
      // empty while the drive page, which asks later, listed them all).
      if (rereads.current.scope !== scope) {
        rereads.current = { scope, count: 0 };
      }

      const incomplete =
        !hasMembers.current &&
        ((resolved.length === 0 && !scope.complete) ||
          resolved.some(member => member === undefined));

      if (!incomplete) {
        rereads.current.count = 0;
      } else if (rereads.current.count < 3) {
        rereads.current.count += 1;
        await collection.refresh();
        if (cancelled) return;

        return extractMembers();
      }

      // Drop commit subjects: they leak into parent= queries when a resource
      // is created/updated, but they're never tree-children. Also dedupe —
      // collection refreshes can race, leaving the same subject indexed
      // twice across pages.
      for (const member of resolved) {
        if (member && !isCommitSubject(member) && !store.isDestroyed(member)) {
          keys.set(canonicalizeScheme(member), undefined);
        }
      }

      await Promise.all(
        Array.from(keys.keys(), async subject => {
          try {
            const resource = await store.getResource(subject);
            if (!cancelled) keys.set(subject, childOrderKey(resource));
          } catch {
            // A single unavailable child keeps its place in the server order.
          }
        }),
      );
      if (cancelled) return;
      loaded = true;
      publish();
      setPage({ total: collection.totalMembers, read: memberCount });

      // Nothing here and no server asked: only half an answer. A socket that
      // came up later used to leave the list empty until a reload.
      if (keys.size === 0 && !scope.complete && !store.serverConnected) {
        offConnected = store.onceServerConnected(() => {
          rereads.current.count = 0;
          collection
            .refresh()
            .then(() => extractMembers())
            .catch(e => store.notifyError(e));
        });
      }
    };

    // Never leave the list empty without saying why.
    extractMembers().catch(e => store.notifyError(e));

    return () => {
      cancelled = true;
      off();
      offConnected?.();
    };
  }, [collection, disabled, drive, limit, parentSubject, ready, scope, store]);

  return {
    subjects: disabled ? [] : subjects,
    loading: disabled ? false : !ready,
    total: disabled ? 0 : total,
    hasMore: !disabled && read === limit && read < total,
  };
}
