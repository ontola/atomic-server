// @wc-ignore-file
import { core, type JSONValue, type Store } from '@tomic/react';
import { formMistake } from '@chunks/AppPage/checkAnswers.js';
import { tableOfRow } from '@chunks/AppPage/tableQuestions';
import { columnsOf, reachFields, reachUp, type Contacts } from './formContacts';
import type { FormAsk } from './hostUIRequests';

/** Where what a form saves goes, and what is in its fields to begin with. */
export interface FormPlace {
  classSubject: string;
  parent: string;
  values: Record<string, JSONValue>;
  /** Named to the person when it is not of the app itself. */
  table?: string;
}

/**
 * Whether an app may show the form it asks for, and where that saves to.
 *
 * Under the app, or a row of any table: the person fills it in, reads which
 * table it is for and saves it themselves, so it is their edit and not one of
 * the app. Nothing else, as they see the fields and not what a resource is for.
 *
 * The app gets the subject of what was saved, never a value. Still it has to be
 * allowed to read the row, or the table a new one goes to: whether there is a
 * form tells what is there, and an app that may not read a row has nothing to
 * show it for.
 *
 * With `contacts` the person is asked before each other server that the form or
 * these checks look something up on. A packaged view has none: it was installed,
 * and nothing else it does asks that either.
 */
export async function formPlace(
  store: Store,
  ask: FormAsk,
  {
    writeRoot,
    mayWriteUnder,
    requireRead,
    contacts,
  }: {
    writeRoot: string;
    mayWriteUnder: (subject: string) => Promise<boolean>;
    requireRead: (subject: string) => Promise<unknown>;
    contacts?: Contacts;
  },
): Promise<FormPlace> {
  // Before anything else: also a refusal here says what is there.
  const target = ask.subject ?? ask.parent ?? writeRoot;
  await requireRead(target);
  if (contacts) await reachUp(store, contacts, [target]);

  const edited = ask.subject ? await store.getResource(ask.subject) : undefined;
  if (edited?.error) throw edited.error;

  const parent = edited
    ? String(edited.get(core.properties.parent))
    : (ask.parent ?? writeRoot);
  const [firstClass] = edited?.getClasses() ?? [];
  const table = await tableOfRow(
    store,
    edited
      ? { op: 'destroy', subject: edited.subject }
      : { op: 'create', parent, isA: [ask.classSubject!] },
  );
  const inTable = table ? await store.getResource(table) : undefined;
  const classSubject =
    ask.classSubject ??
    (inTable?.get(core.properties.classtype) as string | undefined) ??
    firstClass;
  if (!classSubject) throw new Error(`${edited?.subject} has no class`);

  const isOwn = await mayWriteUnder(edited?.subject ?? parent);
  if (!isOwn && !inTable)
    throw new Error(
      'A form is for a resource where this view may write, or a row of a table. Leave parent out to use its default.',
    );

  await contacts?.reach([classSubject, ...Object.keys(ask.propVals)]);

  // The rest of what has no field was refused with the ask (`parseForm`).
  for (const property of Object.keys(ask.propVals)) {
    const { isDynamic } = await store.getProperty(property);
    const mistake = formMistake(property, isDynamic);
    if (mistake) throw new Error(mistake);
  }

  const values = edited
    ? await valuesOf(store, classSubject, edited)
    : ask.propVals;
  if (contacts) await reachFields(store, contacts, classSubject, values);

  return {
    classSubject,
    parent,
    values,
    ...(isOwn || !inTable ? {} : { table: inTable.title }),
  };
}

/** The columns of a row, but for those that are more than a value. */
async function valuesOf(
  store: Store,
  classSubject: string,
  row: Awaited<ReturnType<Store['getResource']>>,
) {
  const rowClass = await store.getResource(classSubject);
  const values: Record<string, JSONValue> = {};

  for (const column of columnsOf(rowClass)) {
    const value = row.get(column) as JSONValue | Uint8Array | undefined;
    if (value === undefined || value instanceof Uint8Array) continue;
    values[column] = value;
  }

  return values;
}
