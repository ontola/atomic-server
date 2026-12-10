import { useEffect, useMemo, useState } from 'react';
import {
  core,
  server,
  unknownSubject,
  useResource,
  useResourceSnapshot,
  useResources,
  useStore,
  useValue,
} from '@tomic/react';
import {
  hasSyncableSetupIndex,
  loadSetupVisibility,
} from '@helpers/syncableNavigationHints';
import type { SetupVisibilityTerms } from '@helpers/syncableMetadata/setupVisibility';

type SetupVisibility = Awaited<ReturnType<typeof loadSetupVisibility>>;
const emptySubjects = new Set<string>();

/** Setup is reached through Apps; the drive displays only installed principals. */
export function useSyncableSetupSubjects(drive: string): Set<string> {
  const store = useStore();
  const snapshot = useResourceSnapshot(drive);
  const resource = snapshot.resource;
  const hasIndex = useMemo(
    () => hasSyncableSetupIndex(snapshot.resource),
    [snapshot],
  );
  const serverOrigin = store.getServerUrl?.() ?? '';
  const [ontologySubject] = useValue(
    resource,
    server.properties.defaultOntology,
  );
  const ontology = useResource(
    hasIndex && typeof ontologySubject === 'string'
      ? ontologySubject
      : unknownSubject,
  );
  const [properties] = useValue(ontology, core.properties.properties);
  const [classes] = useValue(ontology, core.properties.classes);
  const [resolved, setResolved] = useState<{
    drive: string;
    terms: SetupVisibilityTerms;
    visibility: SetupVisibility;
  }>();
  useEffect(() => {
    if (!hasIndex) return;
    let active = true;
    void loadSetupVisibility()
      .then(async visibility => {
        const terms = await visibility.syncableSetupVisibilityTerms(
          store,
          drive,
        );
        if (active) setResolved({ drive, terms, visibility });
      })
      .catch(() => {
        if (active) setResolved(undefined);
      });

    return () => {
      active = false;
    };
  }, [hasIndex, store, drive, ontologySubject, properties, classes]);
  const current = hasIndex && resolved?.drive === drive ? resolved : undefined;
  const [index] = useValue(
    resource,
    current?.terms.properties['syncable-platform-index'] ?? unknownSubject,
  );
  const subjects = useMemo(
    () => current?.visibility.syncableSetupSubjects(index, serverOrigin) ?? [],
    [current, index, serverOrigin],
  );
  const rows = useResources(subjects);

  return useMemo(
    () =>
      current?.visibility.hiddenSyncableSetups(index, rows, current.terms) ??
      emptySubjects,
    [index, rows, current],
  );
}
