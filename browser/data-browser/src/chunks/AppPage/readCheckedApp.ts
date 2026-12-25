// @wc-ignore-file
import {
  core,
  dataBrowser,
  getEffectiveConstraint,
  type Store,
} from '@tomic/react';
import type { CheckedApp } from './checkAnswers.js';
import { handleRequest, isWithinApp } from './hostStore';

const { properties: p, classes } = core;

/** What is handed over of each kind of definition, and nothing else of it. */
const FIELDS = {
  app: [p.name],
  table: [p.name, p.isA, p.classtype, p.parent],
  rowClass: [
    p.shortname,
    p.name,
    p.description,
    p.isA,
    p.requires,
    p.recommends,
    p.constraints,
  ],
  column: [
    p.shortname,
    p.name,
    p.description,
    p.isA,
    p.datatype,
    p.classtype,
    p.allowsOnly,
  ],
  option: [
    p.shortname,
    p.name,
    p.isA,
    dataBrowser.properties.color,
    dataBrowser.properties.emoji,
  ],
};

/**
 * Reads, outside the app, all that its check may know: where its tables are,
 * and how their rows are defined (row classes, their columns, the options of a
 * select column). An app looks those up before it draws anything.
 *
 * This is the boundary of the check, so it is a list of what goes in rather
 * than of what stays out. Never a row, a value, or a person. A table outside
 * the app's own subtree is named, as the app may know it, but not described.
 * And a definition only counts when it has the class of one: the lists it is
 * found through can hold the subject of anything.
 */
export async function readCheckedApp(
  store: Store,
  app: string,
  drive: string,
): Promise<CheckedApp> {
  const resources: CheckedApp['resources'] = {};

  const add = async (
    subject: string,
    kind: keyof typeof FIELDS,
    isA?: string,
  ) => {
    const resource = await store.getResource(subject).catch(() => undefined);
    if (!resource || resource.error || (isA && !resource.hasClasses(isA)))
      return undefined;

    resources[subject] = Object.fromEntries(
      FIELDS[kind].flatMap(property => {
        const value = resource.get(property);

        return value === undefined ? [] : [[property, value]];
      }),
    );

    return resource;
  };

  await add(app, 'app');
  // As the app gets it for real: the two may not differ.
  const data = (await handleRequest(store, app, drive, {
    __atomic: true,
    id: 0,
    op: 'data',
  })) as CheckedApp['data'];

  for (const table of new Set([
    ...(data ? [data.table] : []),
    ...Object.values(data?.tables ?? {}).map(each => each.table),
  ])) {
    if (!(await isWithinApp(store, table, app).catch(() => false))) continue;

    const found = await add(table, 'table', dataBrowser.classes.table);
    const rowClass = found?.get(p.classtype);
    if (typeof rowClass !== 'string') continue;

    const definition = await add(rowClass, 'rowClass', classes.class);
    if (!definition) continue;

    for (const column of [
      ...definition.getSubjects(p.requires),
      ...definition.getSubjects(p.recommends),
    ]) {
      if (!(await add(column, 'column', classes.property))) continue;

      const options =
        getEffectiveConstraint(store, [rowClass], column).enum ?? [];
      for (const option of options)
        if (typeof option === 'string')
          await add(option, 'option', dataBrowser.classes.tag);
    }
  }

  return { app, data, resources };
}
