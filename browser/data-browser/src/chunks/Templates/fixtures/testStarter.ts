// @wc-ignore-file
import { sampleDay } from '@tomic/table-page/TablePage/tableTemplates';
import type { TemplateDefinition } from '../model';
import projectHours from './projectHours.js?raw';

/**
 * A small starter with every kind of part. The tests build it, and it is the
 * worked example of `../README.md`. Not offered anywhere.
 */
export const testStarter = (): TemplateDefinition => ({
  id: 'test',
  title: 'Client work',
  description: 'Projects, hours and what they are worth.',
  icon: '🧪',
  parts: [
    {
      key: 'start',
      kind: 'document',
      name: 'Start here',
      text: [
        'Your work for clients, in **one place**.',
        '# Try this',
        '- [ ] Write an hour in {{timesheet}}',
        '- [ ] Look at {{overview}}',
      ].join('\n'),
    },
    {
      key: 'timesheet',
      kind: 'app',
      name: 'Timesheet',
      emoji: '⏱️',
      source: projectHours,
      tables: ['hours', 'projects'],
    },
    {
      key: 'projects',
      kind: 'table',
      name: 'Projects',
      rowName: 'Project',
      spec: {
        columns: [
          { key: 'rate', name: 'Hourly rate', type: 'decimal' },
          {
            key: 'phase',
            name: 'Phase',
            type: 'select',
            options: [
              { key: 'offer', name: 'Offer' },
              { key: 'running', name: 'Running' },
            ],
            default: 'offer',
          },
        ],
        views: [
          { key: 'all', name: 'All projects', kind: 'table', default: true },
          {
            key: 'phases',
            name: 'Phases',
            kind: 'kanban',
            groupByColumn: 'phase',
          },
        ],
      },
      rows: [
        { _id: 'website', name: 'New website', rate: 80, phase: 'running' },
        { _id: 'photos', name: 'Photo shoot', rate: 95, phase: 'offer' },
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
            relatesTo: 'projects',
          },
          { key: 'date', name: 'Date', type: 'date' },
          { key: 'hours', name: 'Hours', type: 'decimal' },
        ],
        views: [
          {
            key: 'all',
            name: 'All hours',
            kind: 'table',
            default: true,
            derivedColumns: [
              {
                key: 'worth',
                name: 'Amount',
                formula: 'hours * project.rate',
              },
            ],
            aggregates: [{ function: 'sum', computedColumn: 'worth' }],
          },
        ],
      },
      rows: [
        {
          name: 'Sketches',
          project: 'website',
          date: sampleDay(-1),
          hours: 2.5,
        },
        {
          name: 'Location visit',
          project: 'photos',
          date: sampleDay(0),
          hours: 1,
        },
      ],
    },
    {
      key: 'overview',
      kind: 'dashboard',
      name: 'Overview',
      blocks: [
        {
          kind: 'stat',
          title: 'Worth',
          table: 'hours',
          view: 'all',
          measure: { function: 'sum', column: 'worth' },
        },
        {
          kind: 'chart',
          title: 'Projects per phase',
          table: 'projects',
          measure: { function: 'count' },
          chartBy: { column: 'phase' },
        },
        {
          kind: 'create',
          title: 'New project',
          table: 'projects',
          button: {
            label: 'Add project',
            field: 'name',
            presets: [{ kind: 'setValue', column: 'phase', value: 'running' }],
          },
        },
      ],
    },
    {
      key: 'request',
      kind: 'form',
      name: 'Request a project',
      table: 'projects',
      pages: [
        {
          name: 'Your project',
          fields: [
            {
              label: 'What do you need?',
              type: 'short-text',
              column: 'name',
              required: true,
            },
          ],
        },
      ],
    },
    { key: 'sketch', kind: 'canvas', name: 'Sketch' },
    { key: 'chat', kind: 'chatroom', name: 'Chat' },
    { key: 'weekly', kind: 'meeting', name: 'Weekly' },
  ],
});
