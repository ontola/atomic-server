import {
  canonicalizeScheme,
  commits,
  core,
  dataBrowser,
  Datatype,
  isValidSubject,
  server,
  validateDatatype,
  type Constraint,
  type JSONObject,
  type JSONValue,
  type Property,
  type PropVal,
  type Resource,
  type Store,
} from '@tomic/react';
import { isCalendarDate } from '@tomic/ui/helpers/dates/isCalendarDate';
import { ME_VALUE } from './tableFiltering.js';
import { rangeProblem } from './useColumnConstraint.js';

/**
 * The values a new row of a table starts with, keyed by property subject — a
 * Status column's Todo tag, say. Stored on the Table as `table-row-defaults`,
 * so it holds whichever view the row is added from: without it, a task added
 * on the calendar landed in a board's "No status" lane instead of Todo.
 */
export type RowDefaults = Record<string, JSONValue>;

export function readRowDefaults(table: Resource | undefined): RowDefaults {
  const value = table?.get(dataBrowser.properties.tableRowDefaults);

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return value as RowDefaults;
}

/**
 * Fills the table's defaults in under `propVals`. Anything the caller sets
 * explicitly wins, so a card added to a board lane keeps that lane's status.
 */
export function withRowDefaults(
  table: Resource | undefined,
  propVals: Record<string, JSONValue>,
): Record<string, JSONValue> {
  const defaults = readRowDefaults(table);
  const merged: Record<string, JSONValue> = {};

  for (const [property, value] of Object.entries(defaults)) {
    if (value !== undefined && value !== null) {
      merged[property] = structuredClone(value);
    }
  }

  for (const [property, value] of Object.entries(propVals)) {
    if (value !== undefined) {
      merged[property] = value;
    }
  }

  return merged;
}

/** {@link withRowDefaults}, for callers that only hold the table's subject. */
export async function withTableRowDefaults(
  store: Store,
  tableSubject: string,
  propVals: Record<string, JSONValue>,
): Promise<Record<string, JSONValue>> {
  try {
    return withRowDefaults(await store.getResource(tableSubject), propVals);
  } catch {
    // A default is a convenience: failing to read it must not stop the row.
    return propVals;
  }
}

/** The name is what the person types; the others are set by creating the row. */
const NEVER_PREFILLED = new Set<string>([
  core.properties.name,
  core.properties.isA,
  core.properties.parent,
  commits.properties.createdAt,
  commits.properties.lastCommit,
  server.properties.createdBy,
]);

/**
 * The values a row needs to match a view's filters, so a row added in a
 * filtered view stays in it. They win over the table's defaults, and lose to
 * what the caller sets. Only equality names a value: a comparison or a text
 * search is left out, and so is a value the column refuses, since the row could
 * then not be saved. `filters` are resolved ones (`queryFilters`), in which "me"
 * is already the viewer.
 */
export function filterRowValues(
  filters: readonly PropVal[],
  columns: readonly Property[],
  constraintOf: (property: string) => Constraint,
): Record<string, JSONValue> {
  const values: Record<string, JSONValue> = {};

  for (const { property, operator, value } of filters) {
    const column = columns.find(c => c.subject === property);

    if (
      !column ||
      !value ||
      (operator && operator !== 'eq') ||
      NEVER_PREFILLED.has(column.subject)
    ) {
      continue;
    }

    const parsed = parseFilterValue(value, column.datatype);

    if (
      parsed !== undefined &&
      isAccepted(parsed, column.datatype, constraintOf(column.subject))
    ) {
      values[column.subject] = parsed;
    }
  }

  return values;
}

const canonical = (value: JSONValue) =>
  typeof value === 'string' ? canonicalizeScheme(value) : value;

/** Whether saving takes this value for a column with these constraints. */
function isAccepted(
  value: NonNullable<JSONValue>,
  datatype: Datatype,
  constraint: Constraint,
): boolean {
  try {
    validateDatatype(value, datatype);
  } catch {
    return false;
  }

  // A saved filter can outlive the option it names.
  const options = constraint.enum?.map(canonical);
  const items = Array.isArray(value) ? value : [value];

  if (options?.length && !items.every(i => options.includes(canonical(i)))) {
    return false;
  }

  if (Array.isArray(value)) {
    const { minItems = 0, maxItems = Infinity } = constraint;

    return value.length >= minItems && value.length <= maxItems;
  }

  if (typeof value === 'string') {
    const { minLength = 0, maxLength = Infinity, pattern } = constraint;
    const length = [...value].length;

    return (
      length >= minLength &&
      length <= maxLength &&
      (!pattern || pattern.test(value))
    );
  }

  return !rangeProblem(constraint, value);
}

function parseFilterValue(value: string, datatype: Datatype): JSONValue {
  switch (datatype) {
    case Datatype.RESOURCEARRAY:
      return isRowReference(value) ? [value] : undefined;
    case Datatype.ATOMIC_URL:
      return isRowReference(value) ? value : undefined;

    case Datatype.BOOLEAN:
      if (value === 'true') return true;

      return value === 'false' ? false : undefined;

    case Datatype.INTEGER:

    case Datatype.FLOAT: {
      const number = value.trim() === '' ? NaN : Number(value);
      const valid =
        datatype === Datatype.INTEGER
          ? Number.isSafeInteger(number)
          : Number.isFinite(number);

      return valid ? number : undefined;
    }

    case Datatype.DATE:
      return isCalendarDate(value) ? value : undefined;
    case Datatype.STRING:
    case Datatype.SLUG:
    case Datatype.MARKDOWN:
      return value;
    default:
      return undefined;
  }
}

/** Signed out, "me" stays a marker that names nobody. */
function isRowReference(value: string): boolean {
  return value !== ME_VALUE && isValidSubject(value);
}

/** Sets (or, with `undefined`, clears) one property's default and saves. */
export async function setRowDefault(
  table: Resource,
  property: string,
  value: JSONValue,
): Promise<void> {
  const next: JSONObject = { ...readRowDefaults(table) };

  if (value === undefined) {
    delete next[property];
  } else {
    next[property] = value;
  }

  await table.set(dataBrowser.properties.tableRowDefaults, next);
  await table.save();
}
