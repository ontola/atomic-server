import {
  Resource,
  useResource,
  useStore,
  Server,
  unknownSubject,
  core,
  Core,
  type Store,
  type SaveOptions,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { useCallback } from 'react';
import toast from 'react-hot-toast';
import { isContentAddressed } from '@tomic/resource-ui/helpers/propertyIdentity';
import { sortSubjectList } from '@tomic/resource-ui/views/OntologyPage/sortSubjectList';

export function useAddToOntology(ontologySubject?: string) {
  const store = useStore();
  const { drive: driveSubject } = useSettings();
  const drive = useResource<Server.Drive>(driveSubject);

  const targetSubject = useResource<Core.Ontology>(
    ontologySubject ?? drive.props.defaultOntology ?? unknownSubject,
  ).subject;

  return useCallback(
    (resource: Resource, saveOptions?: SaveOptions) =>
      addToOntology(store, driveSubject, targetSubject, resource, saveOptions),
    [store, driveSubject, targetSubject],
  );
}

/**
 * Lists `resource` in the ontology `targetSubject` (and parents it there), or
 * parents it under the drive when the drive has no ontology yet. The hook
 * above resolves the drive's default ontology; this is for callers outside
 * React, which pass {@link driveOntology}.
 */
export async function addToOntology(
  store: Store,
  driveSubject: string,
  targetSubject: string,
  resource: Resource,
  saveOptions?: SaveOptions,
): Promise<void> {
  const hasResolvedOntologySubject =
    targetSubject !== unknownSubject &&
    !targetSubject.startsWith('internal:') &&
    !targetSubject.includes('unknown-subject');

  // The parent of a content-addressed property is part of its ID, so it
  // is never re-parented: it can only be listed in the ontology it
  // already belongs to.
  const fixedParent = isContentAddressed(resource.subject);
  const currentParent = resource.get(core.properties.parent);

  if (fixedParent && currentParent !== targetSubject) {
    toast.error("A property can't be moved to another ontology.");

    return;
  }

  if (!hasResolvedOntologySubject) {
    if (fixedParent) {
      return;
    }

    if (currentParent !== driveSubject) {
      await resource.set(core.properties.parent, driveSubject);
    }

    await resource.save(saveOptions);

    return;
  }

  // A rendered resource can still be a query projection. An edit needs
  // the stored Loro history behind that projection before reading the list.
  const ontology = await store.getResource<Core.Ontology>(targetSubject);
  if (ontology.error) throw ontology.error;

  const groupWrites = !!saveOptions?.localFirst && store.canBatchLocalSaves;

  if (!fixedParent) {
    if (currentParent !== ontology.subject) {
      await resource.set(core.properties.parent, ontology.subject);
    }

    if (!groupWrites) await resource.save(saveOptions);
  }

  if (resource.hasClasses(core.classes.class)) {
    await ontology.set(
      core.properties.classes,
      await sortSubjectList(store, [
        ...(ontology.props.classes ?? []),
        resource.subject,
      ]),
    );
  } else if (resource.hasClasses(core.classes.property)) {
    await ontology.set(
      core.properties.properties,
      await sortSubjectList(store, [
        ...(ontology.props.properties ?? []),
        resource.subject,
      ]),
    );
  } else {
    await ontology.push(core.properties.instances, [resource.subject], true);
  }

  if (groupWrites && !fixedParent) {
    await store.saveResources([resource, ontology], saveOptions);
  } else {
    await ontology.save(saveOptions);
  }
}

/** The drive's default ontology, or `unknownSubject` when it has none. */
export async function driveOntology(
  store: Store,
  driveSubject: string,
): Promise<string> {
  const drive = await store.getResource<Server.Drive>(driveSubject);

  return drive.props.defaultOntology ?? unknownSubject;
}
