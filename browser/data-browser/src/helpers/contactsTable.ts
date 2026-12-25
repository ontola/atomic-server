// @wc-ignore-file
import {
  canonicalizeScheme,
  CollectionBuilder,
  contacts,
  core,
  dataBrowser,
  isNotFound,
  type Resource,
  type Store,
} from '@tomic/react';
import { CONTACTS_TABLE_NAME, isContactsTable } from './hiddenFromChildLists';
import { getOrCreateDriveLocation } from './standardLocations';

/** The table in a private drive that holds the person's Contacts. */
export const getOrCreateContactsTable = (
  store: Store,
  privateDrive: string,
): Promise<string> =>
  getOrCreateDriveLocation(
    store,
    privateDrive,
    contacts.properties.contactsTable,
    {
      isA: dataBrowser.classes.table,
      name: CONTACTS_TABLE_NAME,
      propVals: { [core.properties.classtype]: contacts.classes.contact },
      replaceTrashed: true,
    },
  );

const childrenOfClass = (
  store: Store,
  drive: string,
  parent: string,
  isA: string,
): Promise<string[]> =>
  new CollectionBuilder(store)
    .setDrive(drive)
    .setProperty(core.properties.parent)
    .setValue(parent)
    .addFilter({ property: core.properties.isA, value: isA })
    .setPageSize(100)
    .build({ throwOnError: true })
    .getAllMembers();

/**
 * Moves Contacts that are not in the table yet into it: those older versions
 * put right under the private drive, and the rows of a second Contacts table
 * (two devices that both made one). Does nothing when there are none. A copied
 * invite link is addressed to nobody, so it stays where it is.
 *
 * One Contact that cannot be moved does not stop the others; the first error
 * is thrown at the end.
 */
export async function moveLooseContacts(
  store: Store,
  privateDrive: string,
  table: string,
): Promise<void> {
  const errors: unknown[] = [];
  const isTable = (subject: string) =>
    canonicalizeScheme(subject) === canonicalizeScheme(table);

  /** Runs `move` for each resource of the class still under `from`. */
  const each = async (
    from: string,
    isA: string,
    move: (resource: Resource) => Promise<void>,
  ) => {
    for (const subject of await childrenOfClass(
      store,
      privateDrive,
      from,
      isA,
    )) {
      try {
        const resource = await store.getResource(subject);
        const parent = resource.get(core.properties.parent);

        if (isNotFound(resource.error)) continue;
        if (resource.error) throw resource.error;

        // An index can lag behind: never pull something back out of the Trash.
        if (
          typeof parent === 'string' &&
          canonicalizeScheme(parent) === canonicalizeScheme(from)
        )
          await move(resource);
      } catch (e) {
        errors.push(e);
      }
    }
  };

  const adopt = (from: string, all: boolean) =>
    each(from, contacts.classes.contact, async contact => {
      if (!all && !contact.get(contacts.properties.email)) return;

      await contact.set(core.properties.parent, table);
      await contact.save({ localFirst: true });
    });

  await adopt(privateDrive, false);
  await each(privateDrive, dataBrowser.classes.table, async other => {
    if (!isTable(other.subject) && isContactsTable(other))
      await adopt(other.subject, true);
  });

  if (errors.length > 0) throw errors[0];
}
