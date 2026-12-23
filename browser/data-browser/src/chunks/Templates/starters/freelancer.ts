import { contactSchema, workSchema } from '@tomic/react';
import {
  sampleDay,
  sampleTime,
  tableTemplate,
} from '@tomic/table-page/TablePage/tableTemplates';
import type { TemplateDefinition } from '../model';

/** From start to end, or to now while the timer runs. */
const HOURS = '(coalesce(end, now()) - start) / 3600000.0';
/** Nothing for hours that are not billable, or on a project without a rate. */
const WORTH = 'hours * coalesce(project.rate, 0.0) * coalesce(billable, 0.0)';

/** What an entry is worth comes before its details. */
const ENTRY_ORDER = [
  'name',
  'project',
  'start',
  'hours',
  'worth',
  'end',
  'billable',
];

/** Clients, projects with a rate, hours, expenses, and what it adds up to. */
export const freelancerStarter = (): TemplateDefinition => ({
  id: 'freelancer',
  title: 'Freelancer',
  description: 'Clients, projects, hours and expenses, with your revenue.',
  icon: '💼',
  parts: [
    {
      key: 'start',
      kind: 'document',
      name: 'Start here',
      text: [
        'Keep track of your hours and see what they are worth. The rows are examples: change or delete them.',
        '# Set up',
        '- [ ] Add a client to {{clients}}',
        '- [ ] Add a project to {{projects}}, with its client and hourly rate',
        '- [ ] Start the timer in {{hours}} and choose the project',
        '# How it adds up',
        '- The amount of a time entry is its hours times the **hourly rate** of its project.',
        '- Entries that are not **billable** count as hours, not as revenue.',
        '- {{overview}} shows your hours, revenue and expenses.',
      ].join('\n'),
    },
    {
      key: 'overview',
      kind: 'dashboard',
      name: 'Overview',
      blocks: [
        {
          kind: 'stat',
          title: 'Hours, last 7 days',
          table: 'hours',
          view: 'per-project',
          measure: { function: 'sum', column: 'hours-week' },
        },
        {
          kind: 'stat',
          title: 'Revenue, last 30 days',
          table: 'hours',
          view: 'per-project',
          measure: { function: 'sum', column: 'worth-month' },
        },
        {
          kind: 'stat',
          title: 'Expenses, last 30 days',
          table: 'expenses',
          view: 'per-category',
          measure: { function: 'sum', column: 'spent-month' },
        },
        {
          kind: 'create',
          title: 'New expense',
          table: 'expenses',
          // Beside the three numbers, so the row is full.
          width: 3,
          button: {
            label: 'Add expense',
            field: 'name',
            presets: [{ kind: 'setNow', column: 'date' }],
          },
        },
        {
          kind: 'chart',
          title: 'Revenue per project',
          table: 'hours',
          view: 'per-project',
          measure: { function: 'sum', column: 'worth' },
          chartBy: { column: 'project' },
        },
        {
          kind: 'chart',
          title: 'Hours per month',
          table: 'hours',
          view: 'per-project',
          measure: { function: 'sum', column: 'hours' },
          chartBy: { column: 'start', bucket: 'month' },
        },
        {
          kind: 'view',
          title: 'Projects',
          table: 'projects',
          view: 'board',
          width: 12,
        },
      ],
    },
    {
      key: 'clients',
      kind: 'table',
      name: 'Clients',
      rowName: 'Client',
      spec: {
        columns: [
          { key: 'contact-person', name: 'Contact person', type: 'text' },
          {
            key: 'email',
            name: 'Email',
            type: 'text',
            propertySubject: contactSchema.properties.email,
          },
          { key: 'notes', name: 'Notes', type: 'markdown' },
        ],
        views: [
          { key: 'all', name: 'All clients', kind: 'table', default: true },
        ],
      },
      rows: [
        {
          _id: 'bakery',
          name: CLIENTS.bakery,
          'contact-person': PEOPLE.noor,
          email: 'noor@example.com',
          notes: 'Prefers to call in the afternoon.',
        },
        {
          _id: 'garden',
          name: CLIENTS.garden,
          'contact-person': PEOPLE.sam,
          email: 'sam@example.com',
        },
        {
          _id: 'clinic',
          name: CLIENTS.clinic,
          'contact-person': PEOPLE.mila,
          email: 'mila@example.com',
        },
      ],
    },
    {
      key: 'projects',
      kind: 'table',
      name: 'Projects',
      rowName: 'Project',
      spec: {
        columns: [
          {
            key: 'client',
            name: 'Client',
            type: 'relation',
            relatesTo: 'clients',
          },
          { key: 'rate', name: 'Hourly rate', type: 'decimal', min: 0 },
          {
            // Not `status`: that is the shared status of a task.
            key: 'project-status',
            name: 'Status',
            type: 'select',
            options: [
              { key: 'proposal', name: 'Proposal' },
              // @wc-context: project
              { key: 'active', name: 'Active' },
              // @wc-context: project
              { key: 'finished', name: 'Finished' },
            ],
            default: 'proposal',
          },
        ],
        views: [
          {
            key: 'board',
            name: 'Board',
            kind: 'kanban',
            groupByColumn: 'project-status',
            default: true,
          },
          { key: 'all', name: 'All projects', kind: 'table' },
        ],
      },
      rows: [
        {
          _id: 'website',
          name: 'New website',
          client: 'bakery',
          rate: 80,
          'project-status': 'active',
        },
        {
          _id: 'newsletter',
          name: 'Monthly newsletter',
          client: 'garden',
          rate: 65,
          'project-status': 'active',
        },
        {
          _id: 'photos',
          name: 'Photo shoot',
          client: 'bakery',
          rate: 95,
          'project-status': 'finished',
        },
        {
          _id: 'training',
          name: 'Staff training',
          client: 'clinic',
          rate: 90,
          'project-status': 'proposal',
        },
      ],
    },
    {
      key: 'hours',
      kind: 'table',
      name: 'Hours',
      rowName: 'Time entry',
      spec: {
        columns: [
          {
            key: 'project',
            name: 'Project',
            type: 'relation',
            propertySubject: workSchema.properties.project,
            relatesTo: 'projects',
          },
          {
            key: 'start',
            // @wc-context: moment
            name: 'Start',
            type: 'datetime',
            propertySubject: workSchema.properties.start,
          },
          {
            key: 'end',
            // @wc-context: moment
            name: 'End',
            type: 'datetime',
            propertySubject: workSchema.properties.end,
          },
          {
            key: 'billable',
            name: 'Billable',
            type: 'checkbox',
            propertySubject: workSchema.properties.billable,
            default: true,
          },
        ],
        views: [
          {
            key: 'timer',
            name: 'Timer',
            kind: 'timer',
            groupByColumn: 'start',
            endColumn: 'end',
            derivedColumns: [
              {
                key: 'duration',
                name: 'Duration',
                formula: 'coalesce(end, now()) - start',
                valueKind: 'duration',
              },
            ],
            default: true,
          },
          {
            key: 'all',
            name: 'All entries',
            kind: 'table',
            sortByColumn: 'start',
            sortDesc: true,
            columnOrder: ENTRY_ORDER,
            derivedColumns: [
              { key: 'hours', name: 'Hours', formula: HOURS },
              {
                key: 'worth',
                // @wc-context: money
                name: 'Amount',
                formula: WORTH,
              },
            ],
            aggregates: [
              { function: 'sum', computedColumn: 'hours' },
              { function: 'sum', computedColumn: 'worth' },
            ],
            breakdownColumn: 'start',
            breakdownGranularity: 'month',
          },
          {
            // What the dashboard adds up.
            key: 'per-project',
            name: 'Per project',
            kind: 'table',
            sortByColumn: 'start',
            sortDesc: true,
            columnOrder: ENTRY_ORDER,
            derivedColumns: [
              { key: 'hours', name: 'Hours', formula: HOURS },
              {
                key: 'worth',
                // @wc-context: money
                name: 'Amount',
                formula: WORTH,
              },
              {
                key: 'hours-week',
                name: 'Hours, last 7 days',
                formula: 'if(days(now() - start) < 7, hours, 0.0)',
              },
              {
                key: 'worth-month',
                name: 'Amount, last 30 days',
                formula: 'if(days(now() - start) < 30, worth, 0.0)',
              },
            ],
            aggregates: [
              { function: 'sum', computedColumn: 'hours' },
              { function: 'sum', computedColumn: 'worth' },
              { function: 'sum', computedColumn: 'hours-week' },
              { function: 'sum', computedColumn: 'worth-month' },
            ],
            breakdownColumn: 'project',
            breakdownGranularity: 'exact',
          },
        ],
      },
      rows: [
        {
          name: 'First sketches',
          project: 'website',
          start: sampleTime(-1, 13),
          end: sampleTime(-1, 16, 45),
          billable: true,
        },
        {
          name: 'Kick-off meeting',
          project: 'website',
          start: sampleTime(-2, 9, 30),
          end: sampleTime(-2, 11),
          billable: false,
        },
        {
          name: 'Write the articles',
          project: 'newsletter',
          start: sampleTime(-4, 10),
          end: sampleTime(-4, 12, 30),
          billable: true,
        },
        {
          name: 'Edit the photos',
          project: 'photos',
          start: sampleTime(-6, 13),
          end: sampleTime(-6, 17),
          billable: true,
        },
        {
          name: 'Photos at the bakery',
          project: 'photos',
          start: sampleTime(-12, 9),
          end: sampleTime(-12, 12),
          billable: true,
        },
        {
          name: 'Newsletter of last month',
          project: 'newsletter',
          start: sampleTime(-36, 9),
          end: sampleTime(-36, 13),
          billable: true,
        },
      ],
    },
    {
      key: 'expenses',
      kind: 'table',
      name: 'Expenses',
      rowName: 'Expense',
      spec: expensesSpec(),
      rows: [
        {
          name: 'Train to a client',
          amount: 27.4,
          date: sampleDay(-2),
          'expense-category': 'transport',
        },
        {
          name: 'Design software, one month',
          amount: 15,
          date: sampleDay(-12),
          'expense-category': 'software',
        },
        {
          name: 'Second screen',
          amount: 189,
          date: sampleDay(-20),
          'expense-category': 'other',
        },
        {
          name: 'Hotel, one night',
          amount: 112,
          date: sampleDay(-40),
          'expense-category': 'travel',
        },
      ],
    },
  ],
});

/** The ordinary expenses table, with the last 30 days added up per category. */
function expensesSpec() {
  const { columns, views = [] } = tableTemplate('expenses')!.spec!;

  return {
    columns,
    views: [
      ...views.filter(view => view.key !== 'by-category'),
      {
        key: 'per-category',
        name: 'By category',
        kind: 'table' as const,
        derivedColumns: [
          {
            key: 'spent-month',
            name: 'Amount, last 30 days',
            formula: 'if(days(now() - date) < 30, amount, 0.0)',
          },
        ],
        aggregates: [
          { function: 'sum' as const, column: 'amount' },
          { function: 'sum' as const, computedColumn: 'spent-month' },
        ],
        breakdownColumn: 'expense-category',
        breakdownGranularity: 'exact' as const,
      },
    ],
  };
}

// Names, the same in every language. Outside a function, so never extracted.
const CLIENTS = {
  bakery: 'Bakkerij Vos',
  garden: 'Green & Co',
  clinic: 'Tandartspraktijk West',
};
const PEOPLE = {
  noor: 'Noor Bakker',
  sam: 'Sam de Vries',
  mila: 'Mila Jansen',
};
