import { core, Datatype, type Property } from '@tomic/react';
import { DEFAULT_SIZE_PX } from '@tomic/table';
import { describe, expect, it } from 'vitest';
import { defaultColumnWidth } from './defaultColumnWidth.js';
import type { TableColumn } from './useTableColumns.js';

const column = (datatype: Datatype, subject = 'https://x.test/p') =>
  ({
    key: subject,
    property: { subject, datatype } as Property,
  }) as TableColumn;

describe('defaultColumnWidth', () => {
  it('makes a number or date narrower than text and the name', () => {
    const number = defaultColumnWidth(column(Datatype.FLOAT), 'No');
    const date = defaultColumnWidth(column(Datatype.DATE), 'Due');
    const text = defaultColumnWidth(column(Datatype.STRING), 'Unit');
    const name = defaultColumnWidth(
      column(Datatype.STRING, core.properties.name),
      'Name',
    );

    expect(number).toBeLessThan(date);
    expect(date).toBeLessThan(text);
    expect(text).toBeLessThan(name);
  });

  it('leaves room for a long heading, up to the width of the name', () => {
    const short = defaultColumnWidth(column(Datatype.INTEGER), 'Age');
    const long = defaultColumnWidth(
      column(Datatype.INTEGER),
      'Aantal personen',
    );

    expect(long).toBeGreaterThan(short);
    expect(defaultColumnWidth(column(Datatype.INTEGER), 'x'.repeat(200))).toBe(
      defaultColumnWidth(column(Datatype.STRING, core.properties.name), ''),
    );
  });

  it('keeps the default for a type without a width of its own', () => {
    expect(defaultColumnWidth(column(Datatype.MARKDOWN), 'Notes')).toBe(
      DEFAULT_SIZE_PX,
    );
  });

  it('keeps the width a view or a person gave a column', () => {
    const button = {
      key: 'b',
      virtual: { width: 70 },
    } as unknown as TableColumn;
    const computed = {
      key: 'c',
      virtual: { width: 420 },
      derived: { width: 420 },
    } as unknown as TableColumn;

    expect(defaultColumnWidth(button, 'A long heading here')).toBe(70);
    expect(defaultColumnWidth(computed, 'Total')).toBe(420);
  });
});
