// @vitest-environment jsdom
import { core, dataBrowser, routineEvents, taskSchema } from '@tomic/react';
import { describe, expect, it, vi } from 'vitest';
import type { TemplateDefinition } from '../model';
import { rowsIn, valuesOf } from './apps/openStarterApp.testing';
import { buildStarter } from './buildStarter.testing';
import { householdStarter } from './household';
import { studentStarter } from './student';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const childrenOf = (
  { store }: Awaited<ReturnType<typeof buildStarter>>,
  parent: string,
) =>
  [...store.resources.values()]
    .filter(r => r.get(core.properties.parent) === parent)
    .map(r => r.title);

const today = new Date().toLocaleDateString('sv');

describe.each([
  ['student', studentStarter],
  ['household', householdStarter],
])('the %s starter', (_, starter: () => TemplateDefinition) => {
  it('makes every part, with rows in every table', async () => {
    const built = await buildStarter(starter());
    expect(built.warnings).toEqual([]);
    expect(Object.keys(built.subjects).sort()).toEqual(
      starter()
        .parts.map(part => part.key)
        .sort(),
    );

    for (const [key, table] of Object.entries(built.tables)) {
      expect(table.rowSubjects.length, key).toBeGreaterThanOrEqual(3);
      // Each column kept the key it was given, or an app cannot find it.
      const part = starter().parts.find(p => p.key === key);
      if (part?.kind !== 'table' || !part.spec) continue;
      const row = valuesOf(built, key, rowsIn(built, key)[0]);
      expect(Object.keys(row).sort(), key).toEqual(
        ['name', ...part.spec.columns.map(c => c.key)].sort(),
      );
    }
  });
});

describe('the student starter', () => {
  it('assigns the open assignments to whoever uses it, with a date', async () => {
    const built = await buildStarter(studentStarter());
    const me = built.store.getAgent()!.subject;

    for (const row of rowsIn(built, 'assignments')) {
      expect(row.get(taskSchema.properties.assignees)).toEqual([me]);
      expect(row.get(taskSchema.properties.dueDate)).toMatch(/^\d{4}-/);
      expect(row.get(taskSchema.properties.status)).toHaveLength(1);
    }
  });

  it('puts the cards under the app and has some to practise today', async () => {
    const built = await buildStarter(studentStarter());
    expect(childrenOf(built, built.subjects.flashcards)).toContain('Cards');
    expect(childrenOf(built, built.drive)).not.toContain('Cards');
    const due = rowsIn(built, 'cards').filter(
      row => String(valuesOf(built, 'cards', row)['next-review']) <= today,
    );
    expect(due).toHaveLength(4);
  });

  it('links the documents to the other parts', async () => {
    const { store, subjects } = await buildStarter(studentStarter());

    for (const [document, links] of [
      ['start', ['flashcards', 'assignments', 'notes', 'books', 'cards']],
      ['notes', ['cards']],
    ] as const) {
      const resource = await store.getResource(subjects[document]);
      expect(resource.getClasses()).toContain(dataBrowser.classes.documentV2);
      const content = JSON.stringify(resource.getLoroDoc()!.toJSON());
      for (const link of links) expect(content).toContain(subjects[link]);
      expect(content).not.toContain('{{');
    }
  });
});

describe('the household starter', () => {
  it('puts what the week menu writes under the app', async () => {
    const built = await buildStarter(householdStarter());
    expect(childrenOf(built, built.subjects['week-menu'])).toEqual(
      expect.arrayContaining(['Meals', 'Recipes', 'Groceries']),
    );
    expect(childrenOf(built, built.drive)).toEqual(
      expect.arrayContaining(['Week menu', 'Chores', 'Plants', 'Start here']),
    );
  });

  it('has chores that repeat and meals that link to their recipe', async () => {
    const built = await buildStarter(householdStarter());

    for (const row of rowsIn(built, 'chores')) {
      expect(row.get(taskSchema.properties.repeat)).toHaveLength(1);
      // The schedule has started, and nobody has done an example chore yet.
      expect(
        routineEvents(row.get(taskSchema.properties.routineLog)).map(
          event => event.kind,
        ),
      ).toEqual(['plan']);
    }

    for (const row of rowsIn(built, 'meals')) {
      const { name, recipe } = valuesOf(built, 'meals', row);
      expect((await built.store.getResource(recipe as string)).title).toBe(
        name,
      );
    }
  });
});
