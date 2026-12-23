// @wc-ignore-file
// The three starters below are replaced by translated ones, each in a file of
// its own without the ignore above.
import type { TemplateDefinition } from './model';

/** What an empty drive offers, in the language the app is in right now. */
export const starterTemplates = (): TemplateDefinition[] => [
  {
    id: 'student',
    title: 'Student',
    icon: '🎓',
    description: 'Assignments, reading and a place for your notes.',
    parts: [
      {
        key: 'tasks',
        kind: 'table',
        catalogId: 'project-tasks',
        name: 'Assignments',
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
          'Notes for your classes. Add a page per course, or keep it all here.',
          '# Make it yours',
          '- [ ] Add your first assignment to {{tasks}}',
          '- [ ] Add a book to {{books}}',
          '- [ ] Write down one thing you learned today',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'team',
    title: 'Team',
    icon: '🧩',
    description: 'Projects, shared knowledge and meeting notes.',
    parts: [
      {
        key: 'tasks',
        kind: 'table',
        catalogId: 'project-tasks',
        name: 'Project tasks',
      },
      {
        key: 'wiki',
        kind: 'document',
        name: 'Team handbook',
        text: [
          'We keep decisions in writing, so everyone can find them.',
          '# Set up',
          '- [ ] Add your first task to {{tasks}}',
          '- [ ] Write down how your team works',
          '- [ ] Take notes in {{meetings}} at your next meeting',
        ].join('\n'),
      },
      {
        key: 'meetings',
        kind: 'document',
        name: 'Meeting notes',
        text: [
          '# Agenda',
          '- [ ] What went well?',
          '- [ ] What should we focus on next?',
          '# Decisions',
          'Write down what you decided and who does what.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'personal',
    title: 'Personal',
    icon: '🌱',
    description: 'Reading, projects and everyday ideas.',
    parts: [
      {
        key: 'tasks',
        kind: 'table',
        catalogId: 'project-tasks',
        name: 'Project tasks',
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
        name: 'Notes',
        text: [
          'Write down anything worth coming back to.',
          '# Try these',
          '- [ ] Add a task to {{tasks}}',
          '- [ ] Save a book or article in {{books}}',
        ].join('\n'),
      },
    ],
  },
];
