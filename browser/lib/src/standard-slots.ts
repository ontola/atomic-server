import { Datatype } from './datatypes.js';
import { contacts } from './ontologies/contacts.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { notifications } from './ontologies/notifications.js';
import {
  createSlotSeed,
  isSlotOrigin,
  slotId,
  type SlotSeedInput,
} from './slot.js';
import { taskSchema } from './task-schema.js';
import type { JSONValue } from './value.js';

/**
 * What the app makes by itself in a drive, and exactly how each starts.
 *
 * Keys and contents are permanent once released: devices that disagree on a key
 * make two of a thing, and another content is another seed. Change what one
 * looks like with an ordinary edit after the seed. The Rust twin is
 * `lib/src/standard_slots.rs`; both are held to
 * `lib/tests/fixtures/standard-slots.json`.
 */
export type StandardSlot = Omit<SlotSeedInput, 'origin'>;

/** Description of the auto-created default ontology; marks it as not user-made. */
export const DEFAULT_ONTOLOGY_DESCRIPTION =
  'The default ontology of this drive. Classes and properties created in this drive are organized here.';

const folder = (key: string, name: string): StandardSlot => ({
  key,
  name,
  isA: [dataBrowser.classes.folder],
});

const link = (value: string) => ({ datatype: Datatype.ATOMIC_URL, value });
const links = (...value: string[]) => ({
  datatype: Datatype.RESOURCEARRAY,
  value,
});
const text = (value: string) => ({ datatype: Datatype.STRING, value });
const json = (value: JSONValue) => ({ datatype: Datatype.JSON, value });

/** The values of a slot, for a place where it is an ordinary resource. */
export const slotValues = (
  extra: StandardSlot['extra'] = {},
): Record<string, JSONValue> =>
  Object.fromEntries(
    Object.entries(extra).map(([prop, { value }]) => [prop, value]),
  );

/** The standard locations of a drive. Contacts, the Inbox and the AI chats are
 * in the private drive. */
export const standardSlots = {
  trash: folder('trash', 'Trash'),
  comments: folder('comments', 'Comments'),
  aiChats: folder('ai-chats', 'AI Chats'),
  appIdentities: folder('app-identities', 'App identities'),
  inbox: {
    key: 'inbox',
    name: 'Inbox',
    isA: [notifications.classes.inbox],
  },
  followSessions: {
    key: 'follow-sessions',
    name: 'Follow sessions',
    isA: [dataBrowser.classes.chatroom],
  },
  // Its rows are of a shared class, so it has no class or columns of its own.
  contacts: {
    key: 'contacts',
    name: 'Contacts',
    isA: [dataBrowser.classes.table],
    extra: { [core.properties.classtype]: link(contacts.classes.contact) },
  },
  ontology: {
    key: 'ontology',
    name: 'Ontology',
    isA: [core.classes.ontology],
    extra: {
      [core.properties.shortname]: {
        datatype: Datatype.SLUG,
        value: 'ontology',
      },
      [core.properties.description]: {
        datatype: Datatype.MARKDOWN,
        value: DEFAULT_ONTOLOGY_DESCRIPTION,
      },
      [core.properties.classes]: links(),
      [core.properties.properties]: links(),
      [core.properties.instances]: links(),
    },
  },
} satisfies Record<string, StandardSlot>;

/**
 * The slots in `drive` that lists of its children leave out, as canonical
 * subjects: every standard location but the follow sessions chat. None for a
 * drive that has an address instead of an Atomic ID.
 */
export const hiddenSlotIds = (drive: string): string[] =>
  isSlotOrigin(drive)
    ? Object.values(standardSlots)
        .filter(slot => slot !== standardSlots.followSessions)
        .map(({ key }) => slotId(drive, key))
    : [];

const { status, dueDate, assignees, body } = taskSchema.properties;
const { Todo, Doing, Blocked, Done } = taskSchema.tags;

/** The seeds of a drive's standard task table and of what belongs to it. */
export function taskTableSeeds(drive: string) {
  const table = slotId(drive, 'tasks');
  const view = (
    key: string,
    name: string,
    kind: string,
    extra: SlotSeedInput['extra'] = {},
  ) =>
    createSlotSeed({
      origin: table,
      key: `view/${key}`,
      name,
      isA: [dataBrowser.classes.view],
      extra: { [dataBrowser.properties.viewKind]: text(kind), ...extra },
    });

  const views = [
    view('board', 'Board', 'kanban', {
      [dataBrowser.properties.viewGroupBy]: link(status),
    }),
    view('mine', 'Assigned to me', 'table'),
    view('schedule', 'Schedule', 'calendar', {
      [dataBrowser.properties.viewGroupBy]: link(dueDate),
    }),
    view('all', 'All tasks', 'table', {
      [dataBrowser.properties.viewSortBy]: link(dueDate),
      [dataBrowser.properties.viewSortDesc]: {
        datatype: Datatype.BOOLEAN,
        value: false,
      },
    }),
  ];

  const row = createSlotSeed({
    origin: table,
    key: 'row',
    name: 'Task',
    isA: [core.classes.class],
    extra: {
      [core.properties.shortname]: { datatype: Datatype.SLUG, value: 'task' },
      [core.properties.description]: {
        datatype: Datatype.MARKDOWN,
        value: 'Represents a row in the Tasks table',
      },
      [core.properties.recommends]: links(
        core.properties.name,
        status,
        dueDate,
        assignees,
        body,
      ),
      [core.properties.constraints]: json({
        [status]: { enum: [Todo, Doing, Blocked, Done], maxItems: 1 },
      }),
    },
  });

  return {
    row,
    views,
    table: createSlotSeed({
      origin: drive,
      key: 'tasks',
      name: 'Tasks',
      isA: [dataBrowser.classes.table],
      extra: {
        [core.properties.classtype]: link(row.id),
        [dataBrowser.properties.tableRowDefaults]: json({ [status]: [Todo] }),
        [dataBrowser.properties.tableViews]: links(...views.map(v => v.id)),
        [dataBrowser.properties.tableDefaultView]: link(views[0].id),
      },
    }),
  };
}
