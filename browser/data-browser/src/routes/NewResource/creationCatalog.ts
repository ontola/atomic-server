import { ai, canvas, core, dataBrowser, forms } from '@tomic/lib';
import { tableTemplates } from '@tomic/table-page/TablePage/tableTemplates';

// The words are functions, so they are in the language the app is in: the
// extractor skips a string outside one. The English `title` is not shown; it
// keeps a thing findable by its English name.
export const BASIC_CREATIONS = [
  {
    subject: dataBrowser.classes.table,
    title: 'Table',
    label: () => 'Table',
    description: () => 'Organize data in rows, boards and other views.',
  },
  {
    subject: dataBrowser.classes.documentV2,
    title: 'Document',
    label: () => 'Document',
    description: () => 'Write notes, plans or something worth sharing.',
  },
  {
    // Not a class: a task is a row in the drive's task table (`useNewTask`).
    action: 'task',
    title: 'Task',
    label: () => 'Task',
    description: () => 'Add a task assigned to you in this drive.',
  },
  {
    subject: ai.classes.aiChat,
    title: 'AI chat',
    label: () => 'AI chat',
    description: () => 'Start a dedicated conversation with an assistant.',
  },
  {
    subject: dataBrowser.classes.folder,
    title: 'Folder',
    label: () => 'Folder',
    description: () => 'Keep related work together.',
  },
  {
    subject: dataBrowser.classes.dashboard,
    title: 'Dashboard',
    label: () => 'Dashboard',
    description: () => 'Bring tables, charts and resources together.',
  },
  {
    subject: dataBrowser.classes.meeting,
    title: 'Meeting',
    label: () => 'Meeting',
    description: () => 'Capture a conversation and its notes.',
  },
  {
    subject: dataBrowser.classes.chatroom,
    title: 'Chat room',
    label: () => 'Chat room',
    description: () => 'Start a conversation with your team.',
  },
  {
    subject: canvas.classes.canvas,
    title: 'Canvas',
    label: () => 'Canvas',
    description: () => 'Arrange ideas on a shared canvas.',
  },
  {
    subject: core.classes.ontology,
    title: 'Ontology',
    label: () => 'Ontology',
    description: () => 'Define reusable resource types and properties.',
  },
  {
    subject: forms.classes.form,
    title: 'Form',
    label: () => 'Form',
    description: () => 'Collect answers from anyone with a link, into a table.',
  },
];

/**
 * These classes are minted per drive, so they must be offered before they exist.
 *
 * `searchOnly` ones stay out of the Start blank grid. A Plugin is a script,
 * which few people come here to write. A blank Website or App is only a
 * starting point for the assistant: without it, an App's code cannot be changed
 * from its page and a Website's design cannot be changed at all. They still
 * turn up when searched for by name, so they can be made without AI.
 */
export const DRIVE_CREATIONS = [
  {
    shortname: 'plugin-script',
    title: 'Plugin',
    label: () => 'Plugin',
    description: () =>
      'Create a script or automation and review its proposed changes.',
    searchOnly: true,
  },
  {
    shortname: 'website-project',
    title: 'Website',
    label: () => 'Website',
    description: () => 'Build a website from your documents and tables.',
    searchOnly: true,
  },
  {
    shortname: 'app',
    title: 'App',
    label: () => 'App',
    description: () => 'Create an interactive app backed by its own data.',
    searchOnly: true,
  },
] as const;

export type DriveCreation = (typeof DRIVE_CREATIONS)[number]['shortname'];

export function matchesCreationSearch(
  query: string,
  ...values: string[]
): boolean {
  const haystack = values.join(' ').toLocaleLowerCase();

  return query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .every(word => haystack.includes(word));
}
/** In the current language, so asked for while rendering. */
export const creationTableTemplates = () =>
  tableTemplates().filter(t => t.spec);

/**
 * Offer assistant-filled alternatives to the blank starters above.
 *
 * Every seed is deliberately unfinished. A suggestion puts its seed in the
 * composer with the caret at the end instead of sending it, because "build me
 * an app" on its own tells the assistant nothing and it would only have to ask
 * the same question back.
 */
export const AI_BUILD_SUGGESTIONS: AIBuildSuggestion[] = [
  {
    id: 'app',
    label: () => 'App',
    seed: () => 'Build an app that ',
    shortname: 'app',
  },
  {
    id: 'website',
    label: () => 'Website',
    seed: () => 'Build a website for ',
    shortname: 'website-project',
  },
  {
    id: 'dashboard',
    label: () => 'Dashboard',
    seed: () => 'Build a dashboard showing ',
    subject: dataBrowser.classes.dashboard,
  },
  {
    id: 'table',
    label: () => 'Custom table',
    seed: () => 'Build a table for tracking ',
    subject: dataBrowser.classes.table,
  },
];

export interface AIBuildSuggestion {
  id: string;
  label: () => string;
  seed: () => string;
  /** The class whose icon this wears, for the ones with a fixed subject. */
  subject?: string;
  /** Used instead for App and Website, which are minted per drive. */
  shortname?: string;
}

/**
 * Whether the composer still holds nothing but a suggestion.
 *
 * Suggestions replace what is in the composer, so they are only offered while
 * there is nothing of the user's own to lose. Setting a textarea's value from
 * code does not go on the browser's undo stack, so a click that wiped a
 * half-written description could not be taken back.
 */
export function isUntouchedSuggestion(prompt: string): boolean {
  return (
    prompt === '' || AI_BUILD_SUGGESTIONS.some(item => item.seed() === prompt)
  );
}
