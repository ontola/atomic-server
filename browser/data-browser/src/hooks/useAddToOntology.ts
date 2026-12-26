import {
  Resource,
  useStore,
  Server,
  unknownSubject,
  core,
  Core,
  type Store,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { useCallback } from 'react';
import toast from 'react-hot-toast';
import { isContentAddressed } from '@tomic/resource-ui/helpers/propertyIdentity';
import { sortSubjectList } from '@tomic/resource-ui/views/OntologyPage/sortSubjectList';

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

/**
 * Lists `resource` in the ontology `targetSubject` (and parents it there), or
 * parents it under the drive when the drive has no ontology yet. Callers
 * outside React pass {@link driveOntology}.
 */
export async function addToOntology(
  store: Store,
  driveSubject: string,
  targetSubject: string,
  resource: Resource,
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

    await resource.set(core.properties.parent, driveSubject);
    await resource.save();

    return;
  }

  // A rendered resource can still be a query projection. An edit needs
  // the stored Loro history behind that projection before reading the list.
  const ontology = await store.getResource<Core.Ontology>(targetSubject);
  if (ontology.error) throw ontology.error;

  if (!fixedParent) {
    await resource.set(core.properties.parent, ontology.subject);
    await resource.save();
  }

  if (resource.hasClasses(core.classes.class)) {
    const classes = ontology.props.classes ?? [];

    // A retry can find the membership from a previous failed save.
    if (!classes.includes(resource.subject)) {
      await ontology.set(
        core.properties.classes,
        await sortSubjectList(store, [...classes, resource.subject]),
      );
    }
  } else if (resource.hasClasses(core.classes.property)) {
    await ontology.set(
      core.properties.properties,
      await sortSubjectList(store, [
        ...(ontology.props.properties ?? []),
        resource.subject,
      ]),
    );
  } else {
    ontology.push(core.properties.instances, [resource.subject], true);
  }

  await ontology.save();
}

/** The drive's default ontology, or `unknownSubject` when it has none. */
export async function driveOntology(
  store: Store,
  driveSubject: string,
): Promise<string> {
  const drive = await store.getResource<Server.Drive>(driveSubject);

  return drive.props.defaultOntology ?? unknownSubject;
}
