// @wc-ignore-file
import {
  contacts,
  core,
  Datatype,
  type QueryFilter,
  type Resource,
  type Store,
} from '@tomic/react';
import { getOrCreateContactsTable, moveLooseContacts } from './contactsTable';

export interface PendingInvite {
  /** The Contact in the inviter's private drive. */
  subject: string;
  /** Empty for an invite link: it is not addressed to anyone. */
  email: string;
  /** True when this records a copied invite link rather than an email invite. */
  link?: boolean;
  role: 'read' | 'write';
  sentAt?: number;
}

/**
 * An invite sent by email is kept as a Contact in the inviter's own private
 * drive, never on the shared resource, so the address stays private. The
 * address is not stored anywhere an Agent could be matched to it, so the
 * Contact stays until the inviter removes it. It is a row of the drive's
 * Contacts table.
 */
export function pendingInviteQuery(
  privateDrive: string | undefined,
  target: string,
): QueryFilter {
  return {
    property: contacts.properties.invitedTo,
    value: privateDrive ? target : undefined,
    filters: [
      { property: core.properties.isA, value: contacts.classes.contact },
    ],
    drive: privateDrive,
    sort_by: contacts.properties.invitedAt,
  };
}

/**
 * Copying an invite link is recorded like an email invite, so that "someone
 * was invited" is derivable and syncs across devices. The Contact class
 * requires `email`, so a link record keeps it as an empty string: it is
 * addressed to nobody. Changing the class to make it optional would need every
 * server to be upgraded first; an empty address needs nothing.
 */
export const INVITE_LINK_NAME = 'Invite link';

export function pendingInviteProps(
  invite: Omit<PendingInvite, 'subject'> & { target: string },
): Record<string, string | number> {
  return {
    // Data, not UI: the list shows "Invite link" in the viewer's language.
    [core.properties.name]: invite.email || INVITE_LINK_NAME,
    [contacts.properties.email]: invite.email,
    [contacts.properties.invitedTo]: invite.target,
    [contacts.properties.invitedRole]: invite.role,
    [contacts.properties.invitedAt]: invite.sentAt ?? Date.now(),
  };
}

/** Reads a Contact as a pending invite, or undefined if it is not one. */
export function toPendingInvite(resource: Resource): PendingInvite | undefined {
  const email = resource.get(contacts.properties.email);

  if (typeof email !== 'string') return undefined;

  const role = resource.get(contacts.properties.invitedRole);
  const sentAt = resource.get(contacts.properties.invitedAt);

  return {
    subject: resource.subject,
    email,
    ...(email === '' ? { link: true } : {}),
    role: role === 'write' ? 'write' : 'read',
    sentAt: typeof sentAt === 'number' ? sentAt : undefined,
  };
}

/**
 * Where new Contacts go. The invite itself may already have been sent, so
 * without a table they still have to be recorded: right under the drive, as
 * older versions did. Nothing lists them there, and they move later.
 */
async function contactsParent(
  store: Store,
  privateDrive: string,
): Promise<string> {
  try {
    const table = await getOrCreateContactsTable(store, privateDrive);
    const warn = (e: unknown) =>
      console.warn('[contacts] Could not move every contact', e);
    void moveLooseContacts(store, privateDrive, table).catch(warn);

    return table;
  } catch (e) {
    console.warn('[contacts] Could not open the Contacts table', e);

    return privateDrive;
  }
}

async function saveContacts(
  store: Store,
  parent: string,
  target: string,
  emails: string[],
  role: 'read' | 'write',
): Promise<string[]> {
  const sentAt = Date.now();

  return Promise.all(
    emails.map(async email => {
      const contact = await store.newResource({
        parent,
        isA: contacts.classes.contact,
        propVals: pendingInviteProps({ email, target, role, sentAt }),
        propDatatypes: {
          [contacts.properties.email]: Datatype.STRING,
          [contacts.properties.invitedTo]: Datatype.ATOMIC_URL,
          [contacts.properties.invitedRole]: Datatype.STRING,
          [contacts.properties.invitedAt]: Datatype.TIMESTAMP,
        },
      });
      await contact.save();
      store.notifyResourceManuallyCreated(contact);

      return contact.subject;
    }),
  );
}

/** Resolves to the saved Contacts, in the order of `emails`. */
export async function savePendingInvites(
  store: Store,
  privateDrive: string,
  target: string,
  emails: string[],
  role: 'read' | 'write',
): Promise<string[]> {
  const parent = await contactsParent(store, privateDrive);

  return saveContacts(store, parent, target, emails, role);
}

/**
 * Records that an invite link for `target` was copied. Not a person, so it is
 * kept out of the Contacts table; only the Share dialog of `target` lists it.
 */
export async function savePendingInviteLink(
  store: Store,
  privateDrive: string,
  target: string,
  role: 'read' | 'write',
): Promise<void> {
  await saveContacts(store, privateDrive, target, [''], role);
}
