import {
  ai,
  core,
  dataBrowser,
  DEFAULT_ONTOLOGY_DESCRIPTION,
  isAgentSubject,
  notifications,
  type Resource,
  server,
} from '@tomic/lib';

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
};

/**
 * Is a resource hidden from child lists? True for the classes above and for a
 * PlainText about an agent (a private note on that agent, see agentNotes.ts).
 * Any other `about` stays visible: users can set it on their own documents.
 */
export function isHiddenFromChildLists(
  classes: readonly string[],
  about?: string | null,
): boolean {
  if (classes.some(c => c in HIDDEN_CLASS_LABELS)) return true;

  return (
    !!about &&
    isAgentSubject(about) &&
    classes.includes(dataBrowser.classes.plainText)
  );
}

/**
 * A leftover copy of a standard location, not the one the drive points to
 * (older clients created one per device or race). Only copies that cannot hold
 * anything a person made: an Inbox (a system class), and the default ontology
 * (its exact name and description) while it has no classes, properties or
 * instances. Folders named "Trash" and the like are kept visible: a copy may
 * hold trashed items, and a person may have made a folder with that name.
 */
export function isDuplicateStandardLocation(child: Resource): boolean {
  if (child.hasClasses(notifications.classes.inbox)) return true;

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
