import {
  GENESIS,
  commits,
  core,
  dataBrowser,
  server,
  taskSchema,
} from '@tomic/react';

/**
 * Server-managed, immutable properties that must never be shown in a resource
 * form or edited by hand.
 *
 * The genesis certificate is set once at creation and is what verifies the
 * resource's DID; letting a user change it would break that proof. The server
 * rejects such edits anyway — this list keeps the UI from ever offering them.
 */
export const NEVER_EDITABLE_PROPS: readonly string[] = [GENESIS];

/** Whether a property is hidden from every resource form and cannot be edited. */
export const isNeverEditableProp = (prop: string): boolean =>
  NEVER_EDITABLE_PROPS.includes(prop);

/** Not very useful in most forms: only under Advanced, and not in the form of a
 *  row. An app cannot begin a form with these (`formMistake`). */
export const NON_ESSENTIAL_PROPS: readonly string[] = [
  core.properties.isA,
  core.properties.parent,
  core.properties.write,
  core.properties.read,
  // Set by the app (drive membership, import identity), not by the user.
  'https://atomicdata.dev/properties/drive',
  core.properties.localId,
  commits.properties.lastCommit,
  dataBrowser.properties.subResources,
];

/**
 * Properties a resource's page and its dialog show elsewhere than in the
 * property list: the title, the class line, the share menu, the page
 * decorations. Both pass this to `AllProps` so they list the same rows.
 */
export const SHOWN_ELSEWHERE_PROPS: readonly string[] = [
  // The title
  core.properties.name,
  core.properties.shortname,
  server.properties.filename,
  // The class line, the breadcrumb, the share menu
  core.properties.isA,
  core.properties.parent,
  core.properties.write,
  core.properties.read,
  commits.properties.lastCommit,
  dataBrowser.properties.subResources,
  dataBrowser.properties.tags,
  // Used to group verified edits in task history.
  taskSchema.properties.activityKey,
  // Task history is rendered as check-ins. Raw edits could corrupt the log.
  taskSchema.properties.routineLog,
  // Open invitations are shown next to the assignees.
  taskSchema.properties.invited,
  // Page decorations (icon and cover banner)
  dataBrowser.properties.emoji,
  dataBrowser.properties.coverImage,
];
