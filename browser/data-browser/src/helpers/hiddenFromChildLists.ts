import {
  ai,
  canonicalizeScheme,
  contacts,
  core,
  dataBrowser,
  DEFAULT_ONTOLOGY_DESCRIPTION,
  isAgentSubject,
  notifications,
  type Resource,
  server,
  taskSchema,
} from '@tomic/lib';
import { isProfilePicture } from '@tomic/resource-ui/helpers/profilePicture';

/**
 * Classes kept out of child lists (the AI sidebar reaches them), with the
 * plural label Space usage bundles them under. Meetings are listed: a past
 * meeting has no other place to be found.
 */
export const HIDDEN_CLASS_LABELS: Record<string, string> = {
  [ai.classes.aiChat]: 'AI chats',
  // Records of apps that use the drive; listed in Drive settings instead.
  [server.classes.externalApp]: 'App records',
  // Installed apps are listed in the Apps panel and on the Apps page.
  [server.classes.installation]: 'Installed apps',
  // The published code an Installation runs (shared by every Installation of
  // that version); its Installation page shows it.
  [server.classes.release]: 'App releases',
};

/**
 * Is it a Contact made by an invite (it has `invitedTo`)? Right under a drive
 * that is a copied link, or one not filed in the Contacts table yet, and it is
 * hidden there. A Contact somebody made by hand shows.
 */
export const isInviteContact = (child: Resource): boolean =>
  child.hasClasses(contacts.classes.contact) &&
  !!child.get(contacts.properties.invitedTo);

/**
 * The package Files (`package`, the plugin zip) of the Releases among these
 * resources. Publishing a plugin stores its zip as a File next to the Release,
 * so it is as much plumbing as the Release itself; a list that hides Releases
 * hides these too. Subjects are canonical (`canonicalizeScheme`).
 */
export function releasePackageFiles(
  resources: Iterable<Resource>,
): Set<string> {
  const files = new Set<string>();

  for (const resource of resources) {
    if (!resource.getClasses().includes(server.classes.release)) continue;
    const file = resource.get(server.properties.package);
    if (typeof file === 'string') files.add(canonicalizeScheme(file));
  }

  return files;
}

/**
 * Is a resource hidden from child lists? True for the classes above and for a
 * PlainText (a private note, see agentNotes.ts) or a File (a profile picture)
 * about an agent. `is_about_an_agent` in `lib/src/host/lists.rs` is the twin.
 * Any other `about` stays visible: users can set it on their own documents.
 */
export function isHiddenFromChildLists(
  classes: readonly string[],
  about?: string | null,
): boolean {
  if (classes.some(c => c in HIDDEN_CLASS_LABELS)) return true;

  return (
    isProfilePicture(classes, about) ||
    (!!about &&
      isAgentSubject(about) &&
      classes.includes(dataBrowser.classes.plainText))
  );
}

/**
 * Is it the task of a checklist item or comment (`newDocTask`): nothing but an
 * assignment, `about` what it is shown in. My tasks and that item show it.
 */
export const isItemTask = (child: Resource): boolean =>
  child.getClasses().length === 0 &&
  child.get(taskSchema.properties.assignees) !== undefined &&
  child.get(dataBrowser.properties.about) !== undefined;

const STANDARD_FOLDER_NAMES = ['Trash', 'AI Chats', 'Comments'];

export const CONTACTS_TABLE_NAME = 'Contacts';

/** The Contacts table of a private drive, or a leftover copy of it. */
export const isContactsTable = (child: Resource): boolean =>
  child.hasClasses(dataBrowser.classes.table) &&
  child.get(core.properties.classtype) === contacts.classes.contact &&
  child.get(core.properties.name) === CONTACTS_TABLE_NAME;

/** Named like a standard location: a copy of it only if it is empty. */
export const isStandardNamedLocation = (child: Resource): boolean =>
  isContactsTable(child) ||
  (child.hasClasses(dataBrowser.classes.folder) &&
    STANDARD_FOLDER_NAMES.includes(child.get(core.properties.name) as string));

/**
 * A leftover copy of a standard location, not the one the drive points to
 * (older clients created one per device or race). Only copies that cannot hold
 * anything a person made: an Inbox (a system class), the default ontology
 * (its exact name and description) while it has no classes, properties or
 * instances, and a Folder named "Trash", "AI Chats" or "Comments" or a
 * Contacts table while it has no children (`childCount` 0; unknown, `undefined`, keeps it visible).
 */
export function isDuplicateStandardLocation(
  child: Resource,
  childCount?: number,
): boolean {
  if (child.hasClasses(notifications.classes.inbox)) return true;
  if (isStandardNamedLocation(child)) return childCount === 0;

  return (
    child.hasClasses(core.classes.ontology) &&
    child.get(core.properties.description) === DEFAULT_ONTOLOGY_DESCRIPTION &&
    [
      core.properties.classes,
      core.properties.properties,
      core.properties.instances,
    ].every(p => ((child.get(p) as unknown[] | undefined) ?? []).length === 0)
  );
}
