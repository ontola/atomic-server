import {
  contactSchema,
  localDateKey,
  moneySchema,
  pipelineSchema,
  taskSchema,
  workSchema,
  type JSONValue,
} from '@tomic/lib';
import type { IconType } from 'react-icons';
import {
  FaBook,
  FaBug,
  FaCartShopping,
  FaDumbbell,
  FaHandshake,
  FaHouse,
  FaListCheck,
  FaReceipt,
  FaSeedling,
  FaStopwatch,
  FaTableCellsLarge,
  FaUserGroup,
} from 'react-icons/fa6';
import type { TableSpec, TableViewSpec } from './createTableFromSpec.js';
import { ME_VALUE } from './tableFiltering.js';

export interface TableTemplate {
  /** Stable, whatever language the rest is in. The assistant picks by it. */
  id: string;
  title: string;
  description: string;
  /** What a single row of this table is called — becomes the row class's name. */
  rowName: string;
  /** Shown on the template's card in the New Table dialog. */
  icon: IconType;
  /** The table to build. Absent for the `blank` starting point. */
  spec?: Omit<TableSpec, 'name' | 'rowName' | 'rows'>;
  /** Example rows, for a starter. A table somebody makes themselves is empty. */
  sampleRows?: Array<Record<string, JSONValue>>;
}

/** The local day `days` from today (`YYYY-MM-DD`), for a date cell. */
export function sampleDay(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);

  return localDateKey(date);
}

/** A moment `days` from today at `hours:minutes`, for a date-and-time cell. */
export function sampleTime(days: number, hours: number, minutes = 0): number {
  const date = new Date();
  date.setDate(date.getDate() + days);

  return date.setHours(hours, minutes, 0, 0);
}

/**
 * The rows assigned to whoever is looking. The filter holds the "me" marker,
 * not a subject, so everyone who opens the view sees their own.
 */
export const assignedToMeView = (): TableViewSpec => ({
  key: 'mine',
  name: 'Assigned to me',
  kind: 'table',
  filters: [{ column: 'assignees', value: ME_VALUE }],
});

/** The shared workflow of a task. My tasks and the board read these options. */
export const taskStatusColumn = (): TableSpec['columns'][number] => ({
  key: 'status',
  name: 'Status',
  propertySubject: taskSchema.properties.status,
  type: 'select',
  options: [
    { key: 'todo', name: 'Todo' },
    { key: 'doing', name: 'Doing' },
    { key: 'blocked', name: 'Blocked' },
    { key: 'done', name: 'Done' },
  ],
  default: 'todo',
});

export const assigneesColumn = (): TableSpec['columns'][number] => ({
  key: 'assignees',
  name: 'Assignees',
  type: 'relation',
  propertySubject: taskSchema.properties.assignees,
});

/**
 * Starting points offered in the New Table dialog (and to the assistant, through
 * `list_table_templates`). `blank` is the default.
 *
 * Every one of these is *data and configuration only* — columns, views, computed
 * columns, totals — and none of them ships a renderer. That is the whole point of
 * `planning/table-templates-and-mini-apps.md`: a mini-app should be a template,
 * not a view kind. Adding one here is the cheapest rung on that ladder, and the
 * same config a person (or the assistant) can build by hand afterwards.
 *
 * A function, so its words are in the language the app is in when a table is
 * made: the extractor only translates strings inside functions. What starts with
 * a capital is translated; the lowercase `key`s are what the rest of a spec (and
 * an app) refers to, and are the same in every language. `@wc-context` splits a
 * word that means something else elsewhere in the app ("Start" is also a button).
 *
 * `tableTemplates.test.ts` checks each spec against the capabilities that
 * actually exist — a column referenced by a total, a sort or a computed column's
 * argument must be a real column of the right datatype.
 */
export function tableTemplates(): TableTemplate[] {
  return [
    {
      id: 'blank',
      title: 'Blank',
      description: 'An empty table you configure yourself.',
      rowName: 'Row',
      icon: FaTableCellsLarge,
    },
    issueTracker(),
    projectTasks(),
    householdChores(),
    timeTracker(),
    expenses(),
    crm(),
    readingList(),
    groceryList(),
    workoutLog(),
    plantCare(),
    guestList(),
  ];
}

/** One template by its id, in the current language. */
export const tableTemplate = (id: string): TableTemplate | undefined =>
  tableTemplates().find(template => template.id === id);

const issueTracker = (): TableTemplate => ({
  id: 'issue-tracker',
  title: 'Issue Tracker',
  description:
    'Open and closed issues in a list, on a kanban board or in a table.',
  rowName: 'Issue',
  icon: FaBug,
  spec: {
    columns: [
      {
        key: 'body',
        name: 'Description',
        type: 'markdown',
        propertySubject: taskSchema.properties.body,
      },
      taskStatusColumn(),
      assigneesColumn(),
      {
        key: 'priority',
        name: 'Priority',
        type: 'select',
        options: [
          { key: 'low', name: 'Low' },
          { key: 'medium', name: 'Medium' },
          { key: 'high', name: 'High' },
        ],
      },
    ],
    views: [
      {
        key: 'issues',
        name: 'Issues',
        kind: 'issues',
        groupByColumn: 'status',
        default: true,
      },
      {
        key: 'board',
        name: 'Board',
        kind: 'kanban',
        groupByColumn: 'status',
      },
      assignedToMeView(),
      { key: 'all', name: 'All issues', kind: 'table' },
    ],
  },
  sampleRows: [
    {
      name: 'Password reset email arrives late',
      body: 'Three people waited more than ten minutes for it.',
      status: 'doing',
      priority: 'high',
      assignees: ME_VALUE,
    },
    {
      name: 'Search does not find names with an accent',
      body: 'Searching for "Zoe" should also find "Zoë".',
      status: 'todo',
      priority: 'medium',
    },
    {
      name: 'Logo is blurry when printed',
      status: 'todo',
      priority: 'low',
    },
    {
      name: 'Menu closes too soon on a phone',
      status: 'done',
      priority: 'medium',
    },
  ],
});

const projectTasks = (): TableTemplate => ({
  id: 'project-tasks',
  title: 'Project tasks',
  description: 'A board, a calendar, and the estimated hours added up.',
  rowName: 'Task',
  icon: FaListCheck,
  spec: {
    columns: [
      taskStatusColumn(),
      {
        key: 'due-date',
        name: 'Due date',
        type: 'date',
        propertySubject: taskSchema.properties.dueDate,
      },
      assigneesColumn(),
      {
        key: 'estimate',
        name: 'Estimate',
        type: 'decimal',
        description: 'In hours',
        min: 0,
      },
      {
        key: 'body',
        name: 'Description',
        type: 'markdown',
        propertySubject: taskSchema.properties.body,
      },
    ],
    views: [
      {
        key: 'board',
        name: 'Board',
        kind: 'kanban',
        groupByColumn: 'status',
        default: true,
      },
      assignedToMeView(),
      {
        key: 'schedule',
        name: 'Schedule',
        kind: 'calendar',
        groupByColumn: 'due-date',
      },
      {
        key: 'all',
        name: 'All tasks',
        kind: 'table',
        sortByColumn: 'due-date',
        sortDesc: false,
        aggregates: [{ function: 'sum', column: 'estimate' }],
        breakdownColumn: 'status',
        breakdownGranularity: 'exact',
      },
    ],
  },
  sampleRows: [
    {
      name: 'Agree on the plan',
      status: 'done',
      'due-date': sampleDay(-3),
      estimate: 2,
      assignees: ME_VALUE,
    },
    {
      name: 'Write the first draft',
      status: 'doing',
      'due-date': sampleDay(2),
      estimate: 6,
      assignees: ME_VALUE,
      body: 'Keep it to two pages.',
    },
    {
      name: 'Ask two people for feedback',
      status: 'todo',
      'due-date': sampleDay(5),
      estimate: 1.5,
    },
    {
      name: 'Publish the final version',
      status: 'todo',
      'due-date': sampleDay(9),
      estimate: 1,
    },
  ],
});

const householdChores = (): TableTemplate => ({
  id: 'household-chores',
  title: 'Household chores',
  description:
    'Plan shared chores, choose who does them and check them off together.',
  rowName: 'Chore',
  icon: FaHouse,
  // No workflow column. A shared check is enough, and this table should
  // never receive unrelated quick-adds from My tasks.
  spec: {
    columns: [
      {
        key: 'repeat',
        name: 'Repeat',
        type: 'select',
        propertySubject: taskSchema.properties.repeat,
        options: [
          { key: 'daily', name: 'Daily' },
          { key: 'weekly', name: 'Weekly' },
          { key: 'monthly', name: 'Monthly' },
          { key: 'quarterly', name: 'Quarterly' },
          { key: 'yearly', name: 'Yearly' },
        ],
        default: 'weekly',
      },
      assigneesColumn(),
    ],
    views: [
      { key: 'schedule', name: 'Schedule', kind: 'table', default: true },
      { key: 'routines', name: 'Routines', kind: 'routines' },
      assignedToMeView(),
    ],
  },
  sampleRows: [
    { name: 'Do the dishes', repeat: 'daily', assignees: ME_VALUE },
    { name: 'Take out the bins', repeat: 'weekly', assignees: ME_VALUE },
    { name: 'Vacuum the living room', repeat: 'weekly' },
    { name: 'Clean the fridge', repeat: 'monthly' },
    { name: 'Test the smoke alarms', repeat: 'quarterly' },
  ],
});

const timeTracker = (): TableTemplate => ({
  id: 'time-tracker',
  title: 'Time tracker',
  description: 'A start/stop timer, grouped by project.',
  rowName: 'Time entry',
  icon: FaStopwatch,
  spec: {
    columns: [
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
        key: 'project',
        name: 'Project',
        type: 'relation',
        propertySubject: workSchema.properties.project,
      },
      {
        key: 'billable',
        name: 'Billable',
        type: 'checkbox',
        propertySubject: workSchema.properties.billable,
      },
    ],
    views: [
      {
        key: 'timer',
        name: 'Timer',
        kind: 'timer',
        // The timer needs both halves of the interval: `groupByColumn` is its
        // start, `endColumn` its end.
        groupByColumn: 'start',
        endColumn: 'end',
        // Duration is not a timer feature but a derived column: `elapsed`
        // ticks from Start until End is stamped. Configuration, so the same
        // column is available to any other view or template.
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
      { key: 'all', name: 'All entries', kind: 'table' },
    ],
  },
  sampleRows: [
    {
      name: 'Kick-off meeting',
      start: sampleTime(-2, 9, 30),
      end: sampleTime(-2, 11),
      billable: true,
    },
    {
      name: 'First sketches',
      start: sampleTime(-1, 13),
      end: sampleTime(-1, 16, 45),
      billable: true,
    },
    {
      name: 'Inbox and planning',
      start: sampleTime(-1, 9),
      end: sampleTime(-1, 9, 40),
      billable: false,
    },
  ],
});

const expenses = (): TableTemplate => ({
  id: 'expenses',
  title: 'Expenses',
  description: 'Receipts attached, summed and broken down per month.',
  rowName: 'Expense',
  icon: FaReceipt,
  spec: {
    columns: [
      {
        key: 'amount',
        // @wc-context: money
        name: 'Amount',
        type: 'decimal',
        propertySubject: moneySchema.properties.amount,
      },
      { key: 'date', name: 'Date', type: 'date' },
      {
        key: 'expense-category',
        name: 'Category',
        type: 'select',
        options: [
          { key: 'food', name: 'Food' },
          { key: 'transport', name: 'Transport' },
          { key: 'housing', name: 'Housing' },
          { key: 'software', name: 'Software' },
          { key: 'travel', name: 'Travel' },
          { key: 'other', name: 'Other' },
        ],
      },
      { key: 'receipt', name: 'Receipt', type: 'file' },
      { key: 'remark', name: 'Notes', type: 'text' },
    ],
    views: [
      {
        key: 'all',
        name: 'All expenses',
        kind: 'table',
        sortByColumn: 'date',
        sortDesc: true,
        aggregates: [{ function: 'sum', column: 'amount' }],
        breakdownColumn: 'date',
        breakdownGranularity: 'month',
        columnOrder: ['name', 'date', 'expense-category', 'amount', 'receipt'],
        default: true,
      },
      {
        key: 'by-category',
        name: 'By category',
        kind: 'table',
        aggregates: [
          { function: 'sum', column: 'amount' },
          { function: 'avg', column: 'amount', row: 1 },
        ],
        breakdownColumn: 'expense-category',
        breakdownGranularity: 'exact',
      },
    ],
  },
  sampleRows: [
    {
      name: 'Train to a client',
      amount: 27.4,
      date: sampleDay(-2),
      'expense-category': 'transport',
    },
    {
      name: 'Lunch with the team',
      amount: 46.5,
      date: sampleDay(-6),
      'expense-category': 'food',
      remark: 'Four people',
    },
    {
      name: 'Design software, one month',
      amount: 15,
      date: sampleDay(-12),
      'expense-category': 'software',
    },
    {
      name: 'Hotel, one night',
      amount: 112,
      date: sampleDay(-34),
      'expense-category': 'travel',
    },
  ],
});

const crm = (): TableTemplate => ({
  id: 'crm',
  title: 'Deals (CRM)',
  description: 'A pipeline board, its value, and days since contact.',
  rowName: 'Deal',
  icon: FaHandshake,
  spec: {
    columns: [
      {
        key: 'company',
        name: 'Company',
        type: 'text',
        propertySubject: contactSchema.properties.company,
      },
      {
        key: 'stage',
        name: 'Stage',
        type: 'select',
        propertySubject: pipelineSchema.properties.stage,
        options: [
          { key: 'lead', name: 'Lead' },
          { key: 'contacted', name: 'Contacted' },
          { key: 'proposal', name: 'Proposal' },
          { key: 'won', name: 'Won' },
          { key: 'lost', name: 'Lost' },
        ],
        default: 'lead',
      },
      {
        key: 'amount',
        // @wc-context: money
        name: 'Amount',
        type: 'decimal',
        propertySubject: moneySchema.properties.amount,
      },
      { key: 'last-contact', name: 'Last contact', type: 'date' },
      // Who looks after the deal. The shared property, so it is a person.
      assigneesColumn(),
      { key: 'notes', name: 'Notes', type: 'markdown' },
    ],
    views: [
      {
        key: 'pipeline',
        name: 'Pipeline',
        kind: 'kanban',
        groupByColumn: 'stage',
        default: true,
      },
      assignedToMeView(),
      {
        key: 'all',
        name: 'All deals',
        kind: 'table',
        // Oldest contact first: the point of the view is who to chase.
        sortByColumn: 'last-contact',
        sortDesc: false,
        derivedColumns: [
          {
            key: 'days-since-contact',
            name: 'Days since contact',
            formula: 'days(now() - last_contact)',
            valueKind: 'days',
          },
        ],
        aggregates: [{ function: 'sum', column: 'amount' }],
        breakdownColumn: 'stage',
        breakdownGranularity: 'exact',
        columnOrder: [
          'name',
          'company',
          'stage',
          'amount',
          'last-contact',
          'days-since-contact',
          'assignees',
        ],
      },
    ],
  },
  sampleRows: [
    {
      name: 'New website',
      company: COMPANIES.bakery,
      stage: 'proposal',
      amount: 8500,
      'last-contact': sampleDay(-4),
      notes: 'Wants to start before the summer.',
    },
    {
      name: 'Maintenance contract',
      company: COMPANIES.garden,
      stage: 'contacted',
      amount: 2400,
      'last-contact': sampleDay(-11),
    },
    {
      name: 'Staff training',
      company: COMPANIES.clinic,
      stage: 'lead',
      amount: 1800,
      'last-contact': sampleDay(-1),
    },
    {
      name: 'Photo shoot',
      company: COMPANIES.bakery,
      stage: 'won',
      amount: 950,
      'last-contact': sampleDay(-20),
    },
  ],
});

const readingList = (): TableTemplate => ({
  id: 'reading-list',
  title: 'Reading list',
  description: 'Books by shelf, with your rating averaged.',
  rowName: 'Book',
  icon: FaBook,
  spec: {
    columns: [
      { key: 'author', name: 'Author', type: 'text' },
      {
        // Not `status`: a table next to this one may use the shared task status,
        // and a book is not a task.
        key: 'reading-status',
        name: 'Status',
        type: 'select',
        options: [
          { key: 'want-to-read', name: 'Want to read' },
          // @wc-context: shelf
          { key: 'reading', name: 'Reading' },
          { key: 'finished', name: 'Finished' },
          { key: 'abandoned', name: 'Abandoned' },
        ],
        default: 'want-to-read',
      },
      {
        key: 'rating',
        name: 'Rating',
        type: 'number',
        description: 'Out of five',
        min: 1,
        max: 5,
      },
      { key: 'finished-on', name: 'Finished on', type: 'date' },
      { key: 'notes', name: 'Notes', type: 'markdown' },
    ],
    views: [
      {
        key: 'shelves',
        name: 'Shelves',
        kind: 'kanban',
        groupByColumn: 'reading-status',
        default: true,
      },
      {
        key: 'all',
        name: 'All books',
        kind: 'table',
        sortByColumn: 'finished-on',
        sortDesc: true,
        aggregates: [{ function: 'avg', column: 'rating' }],
        breakdownColumn: 'reading-status',
        breakdownGranularity: 'exact',
      },
    ],
  },
  sampleRows: [
    {
      name: 'Pride and Prejudice',
      author: AUTHORS.austen,
      'reading-status': 'finished',
      rating: 5,
      'finished-on': sampleDay(-40),
    },
    {
      name: 'Around the World in Eighty Days',
      author: AUTHORS.verne,
      'reading-status': 'finished',
      rating: 4,
      'finished-on': sampleDay(-9),
      notes: 'Shorter than I remembered.',
    },
    {
      name: 'Frankenstein',
      author: AUTHORS.shelley,
      'reading-status': 'reading',
    },
    {
      name: 'The Time Machine',
      author: AUTHORS.wells,
      'reading-status': 'want-to-read',
    },
  ],
});

const groceryList = (): TableTemplate => ({
  id: 'grocery-list',
  title: 'Grocery list',
  description: 'Quick add, tick off what you bought.',
  rowName: 'Item',
  icon: FaCartShopping,
  spec: {
    columns: [
      { key: 'quantity', name: 'Quantity', type: 'number', min: 0 },
      {
        key: 'unit',
        name: 'Unit',
        type: 'text',
        description: 'Such as g or ml. Empty for pieces.',
      },
      {
        key: 'price',
        name: 'Price',
        type: 'decimal',
        description: 'Per item',
        min: 0,
      },
      { key: 'bought', name: 'Bought', type: 'checkbox' },
    ],
    views: [
      {
        key: 'list',
        name: 'List',
        kind: 'table',
        default: true,
        // One tap: the tick is the first, always visible control (a narrow
        // column, so it stays on screen on a phone). Bought, Price stay as columns.
        columns: ['name', 'quantity', 'unit'],
        columnOrder: ['got-it', 'name', 'quantity', 'unit'],
        rowActions: [
          { id: 'got-it', label: 'Got it', kind: 'toggle', column: 'bought' },
        ],
        // The bar you actually use a shopping list through.
        quickAdd: {
          label: 'Add item',
          field: 'name',
          placeholder: 'What do you need?',
        },
      },
    ],
  },
  sampleRows: [
    { name: 'Onions', quantity: 1, price: 0.35, bought: false },
    { name: 'Bread', quantity: 1, price: 2.6, bought: false },
    { name: 'Coffee', quantity: 2, price: 5.5, bought: false },
    { name: 'Milk', quantity: 2, price: 1.2, bought: true },
  ],
});

const workoutLog = (): TableTemplate => ({
  id: 'workout-log',
  title: 'Workout log',
  description: 'Sets, reps and weight per session, with your best lift.',
  // @wc-context: workout
  rowName: 'Set',
  icon: FaDumbbell,
  spec: {
    columns: [
      { key: 'date', name: 'Date', type: 'date' },
      {
        key: 'exercise',
        name: 'Exercise',
        type: 'select',
        options: [
          { key: 'squat', name: 'Squat' },
          { key: 'bench-press', name: 'Bench press' },
          { key: 'deadlift', name: 'Deadlift' },
          { key: 'overhead-press', name: 'Overhead press' },
          { key: 'row', name: 'Barbell row' },
          { key: 'pull-up', name: 'Pull-up' },
        ],
      },
      { key: 'sets', name: 'Sets', type: 'number', min: 0 },
      {
        key: 'reps',
        name: 'Reps',
        type: 'number',
        description: 'Per set',
        min: 0,
      },
      { key: 'weight', name: 'Weight', type: 'decimal' },
    ],
    views: [
      {
        key: 'log',
        name: 'Log',
        kind: 'table',
        sortByColumn: 'date',
        sortDesc: true,
        derivedColumns: [
          {
            key: 'total-reps',
            name: 'Total reps',
            formula: 'sets * reps',
          },
        ],
        aggregates: [
          { function: 'max', column: 'weight' },
          { function: 'sum', column: 'sets', row: 1 },
        ],
        // A press stamps today, so a logged set needs no date typed.
        quickAdd: {
          label: 'Log set',
          presets: [{ kind: 'setNow', column: 'date' }],
        },
        breakdownColumn: 'exercise',
        breakdownGranularity: 'exact',
        columnOrder: [
          'name',
          'date',
          'exercise',
          'sets',
          'reps',
          'total-reps',
          'weight',
        ],
        default: true,
      },
      {
        key: 'calendar',
        name: 'Calendar',
        kind: 'calendar',
        groupByColumn: 'date',
      },
    ],
  },
  sampleRows: [
    {
      name: 'Warm legs first',
      date: sampleDay(-1),
      exercise: 'squat',
      sets: 5,
      reps: 5,
      weight: 60,
    },
    {
      name: 'Last set was hard',
      date: sampleDay(-1),
      exercise: 'bench-press',
      sets: 3,
      reps: 8,
      weight: 42.5,
    },
    {
      name: 'New best',
      date: sampleDay(-4),
      exercise: 'deadlift',
      sets: 1,
      reps: 5,
      weight: 90,
    },
  ],
});

const plantCare = (): TableTemplate => ({
  id: 'plant-care',
  title: 'Plant care',
  description: 'Last watered plus an interval works out what is due.',
  rowName: 'Plant',
  icon: FaSeedling,
  spec: {
    columns: [
      { key: 'species', name: 'Species', type: 'text' },
      {
        key: 'room',
        name: 'Location',
        type: 'select',
        options: [
          { key: 'living-room', name: 'Living room' },
          { key: 'kitchen', name: 'Kitchen' },
          { key: 'bedroom', name: 'Bedroom' },
          { key: 'office', name: 'Office' },
          { key: 'bathroom', name: 'Bathroom' },
          { key: 'balcony', name: 'Balcony' },
        ],
      },
      { key: 'last-watered', name: 'Last watered', type: 'date' },
      {
        key: 'water-every',
        name: 'Water every',
        type: 'number',
        description: 'Days between watering',
        min: 1,
      },
      { key: 'notes', name: 'Notes', type: 'markdown' },
    ],
    views: [
      {
        key: 'all',
        name: 'All plants',
        kind: 'table',
        // Longest unwatered first, so the top of the table is the to-do list.
        sortByColumn: 'last-watered',
        sortDesc: false,
        derivedColumns: [
          {
            key: 'thirsty-for',
            name: 'Thirsty for',
            formula: 'days(now() - last_watered)',
            valueKind: 'days',
          },
          {
            key: 'next-water',
            name: 'Next water',
            formula: 'addDays(last_watered, water_every)',
            valueKind: 'date',
          },
        ],
        columnOrder: [
          'name',
          'species',
          'last-watered',
          'thirsty-for',
          'water-every',
          'next-water',
          'room',
        ],
        // The whole app in one button: you water a plant, you press Watered.
        rowActions: [
          {
            id: 'watered',
            label: 'Watered',
            kind: 'setNow',
            column: 'last-watered',
          },
        ],
        quickAdd: {
          label: 'Add plant',
          field: 'name',
          placeholder: 'Which plant?',
        },
        default: true,
      },
    ],
  },
  sampleRows: [
    {
      name: 'Big one by the window',
      species: SPECIES.monstera,
      room: 'living-room',
      'last-watered': sampleDay(-8),
      'water-every': 7,
    },
    {
      name: 'Basil',
      species: SPECIES.basil,
      room: 'kitchen',
      'last-watered': sampleDay(-1),
      'water-every': 2,
    },
    {
      name: 'Snake plant',
      species: SPECIES.snakePlant,
      room: 'bedroom',
      'last-watered': sampleDay(-12),
      'water-every': 21,
      notes: 'Rather too dry than too wet.',
    },
  ],
});

const guestList = (): TableTemplate => ({
  id: 'guest-list',
  title: 'Guest list',
  description: 'Who is coming and with how many people, totalled per answer.',
  rowName: 'Guest',
  icon: FaUserGroup,
  spec: {
    columns: [
      {
        key: 'rsvp',
        // One word in every language, and all capitals is never extracted.
        name: 'RSVP',
        type: 'select',
        // Empty until somebody answers. There is no option for that,
        // because the form offers every option as an answer.
        options: [
          { key: 'yes', name: 'Yes' },
          { key: 'no', name: 'No' },
          { key: 'maybe', name: 'Maybe' },
        ],
      },
      {
        key: 'party-size',
        name: 'Number of people',
        type: 'number',
        description: 'The guest included',
        min: 1,
      },
      {
        key: 'checked-in',
        name: 'Checked in',
        type: 'checkbox',
      },
      { key: 'dietary-needs', name: 'Dietary needs', type: 'text' },
      {
        key: 'email',
        name: 'Email',
        type: 'text',
        propertySubject: contactSchema.properties.email,
      },
    ],
    views: [
      {
        key: 'guests',
        name: 'All guests',
        kind: 'table',
        sortByColumn: 'name',
        sortDesc: false,
        aggregates: [{ function: 'sum', column: 'party-size' }],
        breakdownColumn: 'rsvp',
        breakdownGranularity: 'exact',
        default: true,
      },
      {
        key: 'by-answer',
        name: 'By answer',
        kind: 'kanban',
        groupByColumn: 'rsvp',
      },
    ],
  },
  sampleRows: [
    {
      name: PEOPLE.noor,
      rsvp: 'yes',
      'party-size': 2,
      'dietary-needs': 'Vegetarian',
      'checked-in': true,
      email: 'noor@example.com',
    },
    {
      name: PEOPLE.sam,
      rsvp: 'yes',
      'party-size': 1,
      email: 'sam@example.com',
    },
    {
      name: PEOPLE.zoe,
      rsvp: 'yes',
      'party-size': 4,
      'dietary-needs': 'No nuts',
      email: 'zoe@example.com',
    },
    {
      name: PEOPLE.mila,
      rsvp: 'maybe',
      'party-size': 2,
      email: 'mila@example.com',
    },
    {
      name: PEOPLE.daan,
      rsvp: 'no',
      'party-size': 1,
      email: 'daan@example.com',
    },
    { name: PEOPLE.jonas, 'party-size': 1, email: 'jonas@example.com' },
  ],
});

// Names, the same in every language. Outside a function, so never extracted.
const COMPANIES = {
  bakery: 'Bakkerij Vos',
  garden: 'Green & Co',
  clinic: 'Tandartspraktijk West',
};
const AUTHORS = {
  austen: 'Jane Austen',
  verne: 'Jules Verne',
  shelley: 'Mary Shelley',
  wells: 'H. G. Wells',
};
const SPECIES = {
  monstera: 'Monstera deliciosa',
  basil: 'Ocimum basilicum',
  snakePlant: 'Dracaena trifasciata',
};
const PEOPLE = {
  noor: 'Noor Bakker',
  sam: 'Sam de Vries',
  zoe: 'Zoë Smit',
  mila: 'Mila Jansen',
  daan: 'Daan Visser',
  jonas: 'Jonas Meijer',
};
