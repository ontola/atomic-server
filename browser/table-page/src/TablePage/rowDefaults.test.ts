import { describe, expect, it } from 'vitest';
import {
  commits,
  core,
  dataBrowser,
  Datatype,
  server,
  type Constraint,
  type Property,
  type PropVal,
  type Resource,
} from '@tomic/react';
import {
  filterRowValues,
  readRowDefaults,
  withRowDefaults,
} from './rowDefaults.js';
import { ME_VALUE } from './tableFiltering.js';

const STATUS = 'https://example.com/status';
const TODO = 'https://example.com/status/todo';
const DOING = 'https://example.com/status/doing';

function tableWith(value: unknown): Resource {
  return {
    get: (property: string) =>
      property === dataBrowser.properties.tableRowDefaults ? value : undefined,
  } as unknown as Resource;
}

describe('row defaults', () => {
  it('reads nothing from a table without defaults', () => {
    expect(readRowDefaults(undefined)).toEqual({});
    expect(readRowDefaults(tableWith(undefined))).toEqual({});
    expect(readRowDefaults(tableWith(['not', 'an', 'object']))).toEqual({});
  });

  it('fills in what the caller leaves out', () => {
    const table = tableWith({ [STATUS]: [TODO] });

    expect(withRowDefaults(table, { name: 'Buy milk' })).toEqual({
      name: 'Buy milk',
      [STATUS]: [TODO],
    });
  });

  it('lets an explicit value win', () => {
    const table = tableWith({ [STATUS]: [TODO] });

    expect(withRowDefaults(table, { [STATUS]: [DOING] })).toEqual({
      [STATUS]: [DOING],
    });
  });

  it('does not share the stored array with the new row', () => {
    const stored = { [STATUS]: [TODO] };
    const row = withRowDefaults(tableWith(stored), {});

    (row[STATUS] as string[]).push(DOING);
    expect(stored[STATUS]).toEqual([TODO]);
  });
});

describe('filterRowValues', () => {
  const COLUMN = 'https://example.com/column';
  const POLLE = 'atomic:agent:polle';

  const read = (
    datatype: Datatype,
    filter: Partial<PropVal>,
    column: Partial<Property> = {},
    constraint: Constraint = {},
  ) => {
    const property = { subject: COLUMN, datatype, ...column } as Property;

    return Object.values(
      filterRowValues(
        [{ property: property.subject, value: '', ...filter }],
        [property],
        () => constraint,
      ),
    )[0];
  };

  it.each([
    [Datatype.RESOURCEARRAY, POLLE, [POLLE]],
    [Datatype.ATOMIC_URL, POLLE, POLLE],
    [Datatype.BOOLEAN, 'true', true],
    [Datatype.BOOLEAN, 'false', false],
    [Datatype.INTEGER, '0', 0],
    [Datatype.INTEGER, '30', 30],
    [Datatype.FLOAT, '-1.5', -1.5],
    [Datatype.DATE, '2026-12-18', '2026-12-18'],
    [Datatype.STRING, 'red', 'red'],
    [Datatype.SLUG, 'red', 'red'],
    [Datatype.MARKDOWN, '*red*', '*red*'],
  ])('reads a filter on a %s column: %s', (datatype, value, expected) => {
    expect(read(datatype, { value })).toEqual(expected);
    expect(read(datatype, { value, operator: 'eq' })).toEqual(expected);
  });

  it.each([
    [Datatype.RESOURCEARRAY, 'no subject'],
    [Datatype.RESOURCEARRAY, ME_VALUE],
    [Datatype.ATOMIC_URL, 'no subject'],
    [Datatype.ATOMIC_URL, ME_VALUE],
    [Datatype.BOOLEAN, 'yes'],
    [Datatype.INTEGER, '1.5'],
    [Datatype.INTEGER, ' '],
    [Datatype.FLOAT, '1e'],
    [Datatype.FLOAT, 'Infinity'],
    [Datatype.DATE, '2026-02-30'],
    [Datatype.TIMESTAMP, '1000'],
    [Datatype.JSON, '{}'],
    [Datatype.STRING, ''],
    [Datatype.SLUG, 'My Thing'],
  ])('leaves a %s column alone for "%s"', (datatype, value) => {
    expect(read(datatype, { value })).toBeUndefined();
  });

  it.each(['gt', 'gte', 'lt', 'lte', 'contains', 'starts_with'] as const)(
    'names no value for %s',
    operator => {
      expect(read(Datatype.STRING, { value: '3', operator })).toBeUndefined();
      expect(read(Datatype.INTEGER, { value: '3', operator })).toBeUndefined();
    },
  );

  it('skips the name, values the row gets anyway, and unknown columns', () => {
    for (const subject of [
      core.properties.name,
      commits.properties.createdAt,
      commits.properties.lastCommit,
      server.properties.createdBy,
    ]) {
      expect(
        read(Datatype.STRING, { value: 'x' }, { subject }),
      ).toBeUndefined();
    }

    expect(
      filterRowValues([{ property: COLUMN, value: 'red' }], [], () => ({})),
    ).toEqual({});
  });

  it('skips an option the column no longer has', () => {
    expect(
      read(Datatype.RESOURCEARRAY, { value: DOING }, {}, { enum: [TODO] }),
    ).toBeUndefined();
    expect(
      read(Datatype.RESOURCEARRAY, { value: TODO }, {}, { enum: [TODO] }),
    ).toEqual([TODO]);
  });

  it.each<[Datatype, string, Constraint, boolean]>([
    [Datatype.INTEGER, '5', { minimum: 1, maximum: 5 }, true],
    [Datatype.INTEGER, '6', { maximum: 5 }, false],
    [Datatype.FLOAT, '0.5', { minimum: 1 }, false],
    [Datatype.INTEGER, '2', { enum: [1, 3] }, false],
    [Datatype.STRING, 'red', { enum: ['red'] }, true],
    [Datatype.STRING, 'red', { maxLength: 2 }, false],
    [Datatype.STRING, 'red', { minLength: 4 }, false],
    [Datatype.STRING, 'red', { pattern: /^b/ }, false],
    [Datatype.STRING, 'red', { pattern: /^r/ }, true],
    [Datatype.RESOURCEARRAY, POLLE, { minItems: 2 }, false],
  ])('on a %s column, %s under %j: %s', (datatype, value, limits, taken) => {
    expect(read(datatype, { value }, {}, limits) !== undefined).toBe(taken);
  });
});
