// @vitest-environment jsdom
import { core, dataBrowser, type Resource } from '@tomic/react';
import {
  computeDerived,
  parseDerivedColumnSpecs,
  rowValuesOf,
} from '@tomic/table-page/TablePage/derivedColumns';
import { useRealFormulaEngine } from '@tomic/table-page/TablePage/formulaEngine.testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { blockValue, buildOnDatabase } from './buildStarter.testing';
import { freelancerStarter } from './freelancer';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

let made: Awaited<ReturnType<typeof buildOnDatabase>>;

beforeAll(async () => {
  await useRealFormulaEngine();
  made = await buildOnDatabase(freelancerStarter());
}, 60_000);

describe('the Freelancer starter', () => {
  it('is made without a warning', () => {
    expect(made.warnings).toEqual([]);
  });

  it('computes hours and amounts through the project of each entry', async () => {
    const { store, tables } = made;
    const { rowSubjects, views } = tables.hours;
    const rows = await Promise.all(rowSubjects.map(s => store.getResource(s)));
    const view = await store.getResource(views['per-project']);
    const specs = parseDerivedColumnSpecs(
      view.get(dataBrowser.properties.viewDerivedColumns),
    );

    const value = (row: Resource, id: string) => {
      const spec = specs.find(s => s.id === id)!;

      return computeDerived(
        spec,
        rowValuesOf(row, spec, specs, s => store.getResourceLoading(s)),
        Date.now(),
        specs,
      );
    };

    expect(
      Object.fromEntries(
        rows.map(row => [row.title, specs.map(spec => value(row, spec.id))]),
      ),
      // Hours, amount, and what of each is recent.
    ).toEqual({
      'First sketches': [3.75, 300, 3.75, 300],
      'Kick-off meeting': [1.5, 0, 1.5, 0],
      'Write the articles': [2.5, 162.5, 2.5, 162.5],
      'Edit the photos': [4, 380, 4, 380],
      'Photos at the bakery': [3, 285, 0, 285],
      'Newsletter of last month': [4, 260, 0, 0],
    });
  });

  it('adds up on the dashboard', async () => {
    const { store, subjects, tables } = made;
    const block = (title: string) =>
      blockValue(store, subjects.overview, title);
    const [website, newsletter, photos] = tables.projects.rowSubjects;

    expect(await block('Hours, last 7 days')).toBe(11.75);
    expect(await block('Revenue, last 30 days')).toBe(1127.5);
    expect(await block('Expenses, last 30 days')).toBeCloseTo(231.4);
    expect(await block('Revenue per project')).toEqual({
      [website]: 300,
      [newsletter]: 422.5,
      [photos]: 665,
    });

    const months = Object.values((await block('Hours per month')) as object);
    expect(months.length).toBeGreaterThan(1);
    expect(months.reduce((sum, hours) => sum + hours, 0)).toBe(18.75);
  });

  it('links projects to clients', async () => {
    const { store, tables } = made;
    const [website] = tables.projects.rowSubjects;
    expect(
      (await store.getResource(website)).get(tables.projects.columns.Client),
    ).toBe(tables.clients.rowSubjects[0]);
  });

  it('counts an entry without a project or an end', async () => {
    const { store, subjects, tables } = made;
    const { tableSubject, classSubject, columns } = tables.hours;
    const running = await store.newResource({
      parent: tableSubject,
      isA: classSubject,
      propVals: {
        [core.properties.name]: 'Running',
        [columns.Start]: Date.now() - 2 * 3_600_000,
        [columns.Billable]: true,
      },
    });
    await running.save();

    expect(
      await blockValue(store, subjects.overview, 'Revenue, last 30 days'),
    ).toBe(1127.5);
    // The dashboard's clock is that of the last whole minute.
    const hours = await blockValue(
      store,
      subjects.overview,
      'Hours, last 7 days',
    );
    expect(hours).toBeGreaterThan(13.7);
    expect(hours).toBeLessThan(13.8);
  });
});
