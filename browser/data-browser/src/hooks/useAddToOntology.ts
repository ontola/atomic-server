import { useStore, type Resource } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { useCallback } from 'react';
import {
  addToOntology,
  driveOntology,
} from '@tomic/resource-ui/helpers/addToOntology';

/**
 * {@link addToOntology} for the drive in use. Without `ontologySubject` it
 * looks the drive's ontology up when called: one taken from the render is
 * missing while the drive still loads, and a class made in the ontology would
 * then be moved out of it.
 */
export function useAddToOntology(ontologySubject?: string) {
  const store = useStore();
  const { drive } = useSettings();

  return useCallback(
    async (resource: Resource) =>
      addToOntology(
        store,
        drive,
        ontologySubject ?? (await driveOntology(store, drive)),
        resource,
      ),
    [store, drive, ontologySubject],
  );
}
