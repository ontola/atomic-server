import {
  sampleDay,
  tableTemplate,
} from '@tomic/table-page/TablePage/tableTemplates';
import { ME_VALUE } from '@tomic/table-page/TablePage/tableFiltering';
import type { TemplateDefinition } from '../model';

/** The team's tasks, handbook, chat and meeting, and how the work stands. */
export const teamStarter = (): TemplateDefinition => ({
  id: 'team',
  title: 'Team',
  description: 'Tasks, a handbook, chat and meetings.',
  icon: '🧩',
  parts: [
    {
      key: 'start',
      kind: 'document',
      name: 'Start here',
      text: [
        'Everything your team works on, in one place.',
        '- [ ] Share this drive with your team',
        '- [ ] Add your first task to {{tasks}} and choose who does it',
        '- [ ] Write down how you work in {{handbook}}',
        '- [ ] Say hello in {{chat}}',
        '- [ ] Use {{weekly}} for your next meeting',
        'What is assigned to you is also in **My tasks**, in the menu (☰).',
      ].join('\n'),
    },
    {
      key: 'overview',
      kind: 'dashboard',
      name: 'Overview',
      blocks: [
        {
          kind: 'create',
          title: 'New task',
          table: 'tasks',
          button: { label: 'Add task', field: 'name' },
        },
        {
          kind: 'stat',
          title: 'Assigned to me',
          table: 'tasks',
          view: 'mine',
          width: 4,
          measure: { function: 'count' },
        },
        {
          kind: 'stat',
          title: 'Blocked',
          table: 'tasks',
          view: 'blocked',
          width: 4,
          measure: { function: 'count' },
        },
        {
          kind: 'chart',
          title: 'Tasks per status',
          table: 'tasks',
          measure: { function: 'count' },
          chartBy: { column: 'status' },
        },
        {
          kind: 'chart',
          title: 'Estimated hours per status',
          table: 'tasks',
          measure: { function: 'sum', column: 'estimate' },
          chartBy: { column: 'status' },
        },
        {
          kind: 'view',
          title: 'Schedule',
          table: 'tasks',
          view: 'schedule',
          width: 12,
        },
      ],
    },
    {
      key: 'tasks',
      kind: 'table',
      name: 'Tasks',
      rowName: 'Task',
      spec: tasksSpec(),
      rows: [
        {
          name: 'Agree on the goals for this quarter',
          status: 'done',
          'due-date': sampleDay(-4),
          estimate: 2,
          assignees: ME_VALUE,
        },
        {
          name: 'Prepare the demo for the client',
          status: 'doing',
          'due-date': sampleDay(2),
          estimate: 5,
          assignees: ME_VALUE,
          body: 'Show the new planning screen first.',
        },
        {
          name: 'Send the invoice for last month',
          status: 'blocked',
          'due-date': sampleDay(1),
          estimate: 0.5,
          body: 'Waiting for the order number.',
        },
        {
          name: 'Write the job posting',
          status: 'todo',
          'due-date': sampleDay(6),
          estimate: 3,
        },
        {
          name: 'Choose a day for the team outing',
          status: 'todo',
          'due-date': sampleDay(12),
          estimate: 1,
        },
      ],
    },
    {
      key: 'handbook',
      kind: 'document',
      name: 'Handbook',
      text: [
        'How we work together. Change it whenever something changes.',
        '# Working together',
        '- We ask questions in {{chat}}, so everyone can read the answer.',
        '- Every task in {{tasks}} has one person who sees it through.',
        '- Stuck? Set the task to **Blocked** and say what you need.',
        '# Decisions',
        'Write down what you decided, why, and when.',
        '# Good to know',
        '- Working hours:',
        '- Who to call when something is down:',
      ].join('\n'),
    },
    { key: 'chat', kind: 'chatroom', name: 'Team chat' },
    { key: 'weekly', kind: 'meeting', name: 'Weekly meeting' },
  ],
});

/** The ordinary project tasks, with a view of what is stuck. */
function tasksSpec() {
  const { columns, views = [] } = tableTemplate('project-tasks')!.spec!;

  return {
    columns,
    views: [
      ...views,
      {
        key: 'blocked',
        name: 'Blocked',
        kind: 'table' as const,
        filters: [{ column: 'status', value: 'blocked' }],
      },
    ],
  };
}
