// @wc-ignore-file
import {
  core,
  dataBrowser,
  getEffectiveConstraint,
  type Store,
} from '@tomic/react';
import { appSourceOf, isAtomicIdentifier } from '@tomic/lib';
import { formTexts } from './formTexts';
import type { CheckedApp } from './checkAnswers.js';
import { entrypointOf } from './appCode';
import { HostError } from '@tomic/plugin';
import { handleRequest, isWithinApp } from './hostStore';
import { questionAbout } from './tableQuestions';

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
    p.isDynamic,
  ],
  option: [
    p.shortname,
    p.name,
    p.isA,
    dataBrowser.properties.color,
    dataBrowser.properties.emoji,
  ],
};

/** Of the tables that the code of an app names. */
const MOST_OUTSIDE = 5;
const SUBJECT = /(?:atomic|did|https?):[^\s'"`<>()[\]{}\\,;]+/g;

/**
 * Reads, outside the app, all that its check may know: where its tables are,
 * and how their rows are defined (row classes, their columns, the options of a
 * select column). An app looks those up before it draws anything.
 *
 * This is the boundary of the check, so it is a list of what goes in rather
 * than of what stays out. Never a row, a value, or a person, nor how many rows
 * there are. A table outside the app's own subtree is only described when the
 * code of the app names its subject, which whoever wrote it had to know. And a definition only counts when it has the class of one: the lists it is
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
  // As the app gets it for real: the two may not differ. An app whose table is
  // not its own has to ask for it first, which a check can't.
  const data = (await handleRequest(store, app, drive, {
    __atomic: true,
    id: 0,
    op: 'data',
  }).catch((e: unknown) => {
    if (!(e instanceof HostError)) throw e;
  })) as CheckedApp['data'];

  /** How the rows of a table are defined. Gives their class. */
  const describe = async (table: string): Promise<string | undefined> => {
    const found = await add(table, 'table', dataBrowser.classes.table);
    const rowClass = found?.get(p.classtype);
    if (typeof rowClass !== 'string') return undefined;

    const definition = await add(rowClass, 'rowClass', classes.class);
    if (!definition) return undefined;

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

    return rowClass;
  };

  for (const table of new Set([
    ...(data ? [data.table] : []),
    ...Object.values(data?.tables ?? {}).map(each => each.table),
  ]))
    if (await isWithinApp(store, table, app).catch(() => false))
      await describe(table);

  const outside: CheckedApp['outside'] = [];

  const { tables, rows } = await namedInCode(store, app, drive, resources);

  for (const table of tables) {
    const rowClass = await describe(table);
    if (!rowClass) continue;
    const writable = await isWithinApp(store, table, app, drive).catch(
      () => false,
    );
    const asks =
      !writable &&
      (await questionAbout(store, { drive, app }, table).catch(
        () => undefined,
      )) === 'ask';
    outside.push({ table, rowClass, writable, asks });
  }

  return {
    app,
    data,
    resources,
    outside,
    rows,
    ...formTexts(Object.keys(resources)),
  };
}

/** The tables that the code of the app names, but for those in `known`, and the
 *  rows. Of a row only in which table it is: the code may take it for one. */
async function namedInCode(
  store: Store,
  app: string,
  drive: string,
  known: CheckedApp['resources'],
): Promise<{ tables: string[]; rows: NonNullable<CheckedApp['rows']> }> {
  const tables: string[] = [];
  const rows: NonNullable<CheckedApp['rows']> = {};
  const script = await entrypointOf(store, app, drive).catch(() => undefined);
  // The code of a package is not in the drive, nor written for its tables.
  if (!script || script === app) return { tables, rows };
  const code = await appSourceOf(store, drive, script).catch(() => undefined);

  for (const subject of new Set(code?.match(SUBJECT))) {
    if (tables.length === MOST_OUTSIDE) break;
    // Never asks another server for what the code of an app names.
    if (
      subject in known ||
      !(
        isAtomicIdentifier(subject) ||
        subject.startsWith(`${store.getServerUrl()}/`)
      )
    )
      continue;
    const resource = await store.getResource(subject).catch(() => undefined);
    if (!resource) continue;

    if (resource.hasClasses(dataBrowser.classes.table)) {
      tables.push(subject);
      continue;
    }

    const parent = resource.get(p.parent);
    if (typeof parent !== 'string') continue;
    const table = await store.getResource(parent).catch(() => undefined);
    const rowClass = table?.get(p.classtype);
    if (typeof rowClass === 'string' && resource.hasClasses(rowClass))
      rows[subject] = { table: parent, rowClass };
  }

  return { tables, rows };
}
