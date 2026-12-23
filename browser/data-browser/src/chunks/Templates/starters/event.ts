import { contactSchema } from '@tomic/react';
import { sampleDay } from '@tomic/table-page/TablePage/tableTemplates';
import { ME_VALUE } from '@tomic/table-page/TablePage/tableFiltering';
import type { TemplateDefinition } from '../model';
import checkin from './apps/checkin.js?raw';

/** A guest list, a form that fills it, and a check-in for at the door. */
export const eventStarter = (): TemplateDefinition => ({
  id: 'event',
  // @wc-context: occasion
  title: 'Event',
  description: 'A guest list, an RSVP form and a check-in at the door.',
  icon: '🎉',
  parts: [
    {
      key: 'start',
      kind: 'document',
      name: 'Start here',
      text: [
        'Know who is coming, and who has arrived. The guests are examples: delete them before you start.',
        '# Before the event',
        '- [ ] Publish {{rsvp}} and send the link to your guests',
        '- [ ] See the answers come in as rows of {{guests}}',
        '- [ ] Plan what has to be done in {{tasks}}',
        '# At the door',
        '- [ ] Open {{checkin}} on a phone or tablet and tap a guest who arrives',
        'Every answer to the form is a new guest. Did you add someone yourself? Then fill in their answer in {{guests}}, so they are not listed twice.',
      ].join('\n'),
    },
    {
      key: 'checkin',
      kind: 'app',
      name: 'Check-in',
      emoji: '✅',
      description: 'Find a guest by name and check them in.',
      source: checkin,
      tables: ['guests'],
    },
    {
      key: 'guests',
      kind: 'table',
      name: 'Guests',
      rowName: 'Guest',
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
      rows: [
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
    },
    {
      key: 'rsvp',
      kind: 'form',
      name: 'RSVP',
      description: 'Let us know if you are coming.',
      table: 'guests',
      pages: [
        {
          name: 'Your answer',
          fields: [
            {
              label: 'Your name',
              type: 'short-text',
              column: 'name',
              required: true,
            },
            {
              label: 'Are you coming?',
              type: 'radio',
              column: 'rsvp',
              required: true,
            },
            {
              label: 'For how many people do you answer?',
              description: 'Yourself included.',
              type: 'number',
              column: 'party-size',
              required: true,
              options: { maximum: 20 },
            },
            {
              label: 'Is there anything you do not eat?',
              type: 'short-text',
              column: 'dietary-needs',
            },
            {
              label: 'Your email address',
              type: 'email',
              column: 'email',
            },
          ],
        },
      ],
    },
    {
      key: 'tasks',
      kind: 'table',
      catalogId: 'project-tasks',
      name: 'To do',
      rows: [
        {
          name: 'Book the venue',
          status: 'done',
          'due-date': sampleDay(-7),
          estimate: 2,
          assignees: ME_VALUE,
        },
        {
          name: 'Send the invitations',
          status: 'doing',
          'due-date': sampleDay(1),
          estimate: 1,
          assignees: ME_VALUE,
        },
        {
          name: 'Order food and drinks',
          status: 'todo',
          'due-date': sampleDay(10),
          estimate: 1.5,
          body: 'Check the dietary needs in the guest list.',
        },
        {
          name: 'Ask someone to stand at the door',
          status: 'todo',
          'due-date': sampleDay(14),
          estimate: 0.5,
        },
      ],
    },
  ],
});

// Names, the same in every language. Outside a function, so never extracted.
const PEOPLE = {
  noor: 'Noor Bakker',
  sam: 'Sam de Vries',
  zoe: 'Zoë Smit',
  mila: 'Mila Jansen',
  daan: 'Daan Visser',
  jonas: 'Jonas Meijer',
};
