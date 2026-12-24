import type { OnboardingTask } from '../../helpers/tasks/onboardingBoard';
import type { TemplateDefinition } from './model';

/** Parts the Welcome template plans: only the document. */
export const WELCOME_PART_COUNT = 1;
/** Welcome drives made before the tasks were in the document have a Tasks
 * table and a Sketch canvas too. */
export const WELCOME_WITH_TABLE_PART_COUNT = 3;

/** The Welcome drive's title, in the language the app is in right now. */
export function welcomeDriveTitle(): string {
  return 'Welcome to Atomic';
}

/**
 * The drive a new person starts in. Not offered as a starter:
 * `startWelcomeDrive` builds it. A function, not a constant, so its words
 * are translated when the drive is made: nothing else reads them by name.
 */
export function welcomeTemplate(): TemplateDefinition {
  return {
    id: 'welcome',
    title: welcomeDriveTitle(),
    icon: '👋',
    description: 'The drive a new person starts in.',
    parts: [
      {
        key: 'welcome',
        kind: 'document',
        name: 'Start here',
        text: [
          'Welcome to Atomic. This drive is yours to play in: change or delete anything you like, including this page. Only you can read it.',
          'Pick a task below to open it. Most tasks check themselves off when you are done.',
          'Lost? Open the menu (☰) and choose **Start here** to come back to this page.',
        ].join('\n'),
      },
    ],
  };
}

/**
 * The practice tasks as they stand in the Welcome document, below its text:
 * two short lists of checklist items, each pointing at its task (`rows`).
 */
export function welcomeTaskBlocks(
  tasks: readonly OnboardingTask[],
  rows: Partial<Record<string, string>>,
) {
  const section = (title: string, items: readonly OnboardingTask[]) => [
    {
      type: 'heading',
      attrs: { level: 3 },
      content: [{ type: 'text', text: title }],
    },
    {
      type: 'taskList',
      content: items.map(item => ({
        type: 'taskItem',
        attrs: { checked: false, task: rows[item.id] },
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: item.title }] },
        ],
      })),
    },
  ];

  return [
    ...section(
      'First steps',
      tasks.filter(task => !task.more),
    ),
    ...section(
      'Discover more',
      tasks.filter(task => task.more),
    ),
  ];
}
