import {
  assignedToMeView,
  assigneesColumn,
  sampleDay,
  taskStatusColumn,
} from '@tomic/table-page/TablePage/tableTemplates';
import { taskSchema } from '@tomic/lib';
import { ME_VALUE } from '@tomic/table-page/TablePage/tableFiltering';
import type { StarterColumn, TemplateDefinition } from '../model';
import flashcards from './apps/flashcards.js?raw';

// Answers in the language that is being learned: the same in every language.
const FRENCH = { library: 'La bibliothèque', tomorrow: 'Demain' };

/** Assignments, a reading list, lecture notes and cards to practise with. */
export const studentStarter = (): TemplateDefinition => ({
  id: 'student',
  title: 'Student',
  description: 'Assignments, reading, lecture notes and flashcards.',
  icon: '🎓',
  parts: [
    {
      key: 'start',
      kind: 'document',
      name: 'Start here',
      text: [
        'Everything for your courses in one place. The examples show how it works; change or delete them as you like.',
        '# Try this',
        '- [ ] Practise a few cards in {{flashcards}}',
        '- [ ] Add your next deadline to {{assignments}}',
        '- [ ] Take notes in {{notes}} during your next lecture',
        '- [ ] Add a book to {{books}}',
        '# Good to know',
        '- Assignments with your name on them are also in **My tasks**, in the menu (☰).',
        '- Your own cards go in {{cards}}: the question is the name, and the app decides when you see it again.',
        '- The courses are examples. Rename them in the Course column.',
      ].join('\n'),
    },
    {
      key: 'assignments',
      kind: 'table',
      name: 'Assignments',
      rowName: 'Assignment',
      spec: {
        columns: [
          courseColumn(),
          {
            key: 'due-date',
            name: 'Due date',
            type: 'date',
            propertySubject: taskSchema.properties.dueDate,
          },
          taskStatusColumn(),
          assigneesColumn(),
          {
            key: 'body',
            name: 'Description',
            type: 'markdown',
            propertySubject: taskSchema.properties.body,
          },
        ],
        views: [
          {
            key: 'all',
            name: 'All assignments',
            kind: 'table',
            sortByColumn: 'due-date',
            sortDesc: false,
            default: true,
          },
          {
            key: 'board',
            name: 'Board',
            kind: 'kanban',
            groupByColumn: 'status',
          },
          {
            key: 'schedule',
            name: 'Schedule',
            kind: 'calendar',
            groupByColumn: 'due-date',
          },
          assignedToMeView(),
        ],
      },
      rows: [
        {
          name: 'Choose a topic for the history essay',
          course: 'history',
          'due-date': sampleDay(-2),
          status: 'done',
          assignees: ME_VALUE,
        },
        {
          name: 'Learn the vocabulary of chapter 3',
          course: 'french',
          'due-date': sampleDay(1),
          status: 'todo',
          assignees: ME_VALUE,
        },
        {
          name: 'Hand in the lab report on osmosis',
          course: 'biology',
          'due-date': sampleDay(4),
          status: 'doing',
          assignees: ME_VALUE,
          body: 'Include the graph and compare it with the expected result.',
        },
        {
          name: 'Write the first version of the essay',
          course: 'history',
          'due-date': sampleDay(9),
          status: 'todo',
          assignees: ME_VALUE,
          body: 'About 1500 words, with at least three sources.',
        },
        {
          name: 'Prepare the presentation with your group',
          course: 'biology',
          'due-date': sampleDay(14),
          status: 'todo',
          assignees: ME_VALUE,
        },
      ],
    },
    {
      key: 'books',
      kind: 'table',
      catalogId: 'reading-list',
      name: 'Reading list',
    },
    {
      key: 'notes',
      kind: 'document',
      name: 'Lecture notes',
      text: [
        '# Biology: how cells get their energy',
        '- **Mitochondria** turn sugar and oxygen into energy the cell can use.',
        '- Cells that work hard, such as muscle cells, have more of them.',
        '- **Question for next time:** what happens when there is not enough oxygen?',
        '# After the lecture',
        '- [ ] Turn the key points into cards in {{cards}}',
        '- [ ] Look up what you did not understand',
        '# Next lecture',
        'Write the date and the topic in the heading, so you can find it again later.',
      ].join('\n'),
    },
    {
      key: 'flashcards',
      kind: 'app',
      name: 'Flashcards',
      description: 'Practise the cards that are due today.',
      emoji: '🧠',
      source: flashcards,
      tables: ['cards'],
    },
    {
      key: 'cards',
      kind: 'table',
      name: 'Cards',
      rowName: 'Card',
      spec: {
        columns: [
          { key: 'answer', name: 'Answer', type: 'text' },
          courseColumn(),
          { key: 'next-review', name: 'Next review', type: 'date' },
          {
            key: 'interval',
            name: 'Interval',
            type: 'number',
            description: 'Days until the card comes back',
          },
        ],
        views: [
          { key: 'all', name: 'All cards', kind: 'table', default: true },
          {
            key: 'courses',
            name: 'By course',
            kind: 'kanban',
            groupByColumn: 'course',
          },
        ],
      },
      rows: [
        {
          name: 'What do mitochondria do?',
          answer: 'They turn sugar and oxygen into energy the cell can use.',
          course: 'biology',
          'next-review': sampleDay(0),
          interval: 2,
        },
        {
          name: 'When did the French Revolution begin?',
          answer: 'In 1789, with the storming of the Bastille on 14 July.',
          course: 'history',
          'next-review': sampleDay(-1),
          interval: 4,
        },
        {
          name: 'How do you say “library” in French?',
          answer: FRENCH.library,
          course: 'french',
          'next-review': sampleDay(0),
          interval: 1,
        },
        {
          name: 'What is osmosis?',
          answer:
            'Water moving through a membrane to the side with the most dissolved particles.',
          course: 'biology',
          'next-review': sampleDay(0),
        },
        {
          name: 'When did the Berlin Wall fall?',
          answer: 'On 9 November 1989.',
          course: 'history',
          'next-review': sampleDay(3),
          interval: 7,
        },
        {
          name: 'How do you say “tomorrow” in French?',
          answer: FRENCH.tomorrow,
          course: 'french',
          'next-review': sampleDay(1),
          interval: 2,
        },
      ],
    },
  ],
});

const courseColumn = (): StarterColumn => ({
  key: 'course',
  name: 'Course',
  type: 'select',
  options: [
    { key: 'biology', name: 'Biology' },
    // @wc-context: course
    { key: 'history', name: 'History' },
    { key: 'french', name: 'French' },
  ],
});
