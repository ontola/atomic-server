import { describe, expect, it } from 'vitest';
import { starterTemplates } from './catalog';
import { testStarter } from './fixtures/testStarter';
import { planTemplate, type TemplatePart } from './model';
import { WELCOME_PART_COUNT, welcomeTemplate } from './welcome';

const plan = (...parts: TemplatePart[]) =>
  planTemplate({ id: 'x', title: 'X', description: '', icon: '', parts });

const table = (
  key: string,
  columns: NonNullable<
    Extract<TemplatePart, { kind: 'table' }>['spec']
  >['columns'],
  rows?: Extract<TemplatePart, { kind: 'table' }>['rows'],
): TemplatePart => ({
  key,
  kind: 'table',
  name: key,
  rowName: 'Row',
  spec: { columns },
  rows,
});

describe('planTemplate', () => {
  it('accepts every starter and the worked example', () => {
    for (const starter of [...starterTemplates(), testStarter()])
      expect(() => planTemplate(starter), starter.id).not.toThrow();
  });

  it('takes the sample rows of a table template, unless told otherwise', () => {
    const tasks = {
      key: 'tasks',
      kind: 'table',
      catalogId: 'project-tasks',
      name: 'Tasks',
    } as const;
    expect(plan(tasks).parts[0]).toMatchObject({
      name: 'Tasks',
      rowName: 'Task',
      rows: expect.arrayContaining([
        expect.objectContaining({ status: 'doing' }),
      ]),
    });
    expect(plan({ ...tasks, rows: [] }).parts[0]).toMatchObject({ rows: [] });
  });

  const text = { key: 'note', name: 'Note', type: 'text' } as const;
  const link = (relatesTo: string) =>
    ({ key: 'to', name: 'To', type: 'relation', relatesTo }) as const;

  it.each<[string, TemplatePart[]]>([
    ['Duplicate', [table('a', [text]), table('a', [text])]],
    [
      'Unknown table template',
      [{ key: 'a', kind: 'table', name: '', catalogId: 'inventory' }],
    ],
    ['has no key', [table('a', [{ name: 'Note', type: 'text' }])]],
    ['unknown table: b', [table('a', [link('b')])]],
    ['in a circle', [table('a', [link('b')]), table('b', [link('a')])]],
    ['unknown column: nope', [table('a', [text], [{ name: 'x', nope: 1 }])]],
    [
      'unknown row of "a"',
      [
        table('a', [text], [{ _id: 'x', name: 'x' }]),
        table('b', [link('a')], [{ name: 'y', to: 'z' }]),
      ],
    ],
    [
      'something else in another table',
      [table('a', [text]), table('b', [{ ...text, type: 'number' }])],
    ],
    [
      'more than one app',
      [table('a', [text]), app('one', 'a'), app('two', 'a')],
    ],
    [
      'unknown view of "a"',
      [
        table('a', [text]),
        {
          key: 'd',
          kind: 'dashboard',
          name: '',
          blocks: [{ kind: 'view', title: '', table: 'a', view: 'nope' }],
        },
      ],
    ],
    [
      'links to an unknown part',
      [{ key: 'd', kind: 'document', name: '', text: 'See {{nope}}' }],
    ],
    [
      'unknown table: a',
      [{ key: 'f', kind: 'form', name: '', table: 'a', pages: [] }],
    ],
  ])('refuses before the first write: %s', (message, parts) => {
    expect(() => plan(...parts)).toThrow(message);
  });
});

function app(key: string, ...tables: [string, ...string[]]): TemplatePart {
  return { key, kind: 'app', name: key, emoji: '', source: '', tables };
}

describe('welcome template', () => {
  const welcome = welcomeTemplate();

  it('plans the Start here document and a canvas, in order', () => {
    const { title, parts } = planTemplate(welcome);

    expect(title).toBe('Welcome to Atomic');
    expect(parts.map(p => [p.kind, p.name])).toEqual([
      ['document', 'Start here'],
      ['canvas', 'Sketch'],
    ]);
  });

  it('keeps the welcome text short', () => {
    const doc = welcome.parts[0];
    if (doc.kind !== 'document') throw new Error('not a document');

    expect(doc.text.split('\n').length).toBeLessThanOrEqual(6);
    expect(doc.text).not.toContain('- [ ]');
    // It has to be true in the app and on a phone too.
    expect(doc.text).not.toMatch(/sidebar|menu button|table/i);
    expect(doc.text).toContain('(☰)');
    expect(welcome.parts).toHaveLength(WELCOME_PART_COUNT);
  });

  it('is not offered as a starter', () => {
    expect(starterTemplates().map(t => t.id)).not.toContain(welcome.id);
  });
});
