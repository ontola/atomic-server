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
    { key: 'guests', kind: 'table', catalogId: 'guest-list', name: 'Guests' },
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
