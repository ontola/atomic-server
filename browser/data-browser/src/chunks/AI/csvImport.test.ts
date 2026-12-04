import { describe, expect, it } from 'vitest';
import {
  csvToTable,
  inferColumnType,
  isCsvFile,
  parseDelimited,
  sniffDelimiter,
  tableNameFromFilename,
} from './csvImport';

describe('parseDelimited', () => {
  it('handles quotes, embedded commas, quotes and newlines', () => {
    const text = 'a,b\n"x, y","say ""hi"""\n"line1\nline2",z\n';

    expect(parseDelimited(text, ',')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['line1\nline2', 'z'],
    ]);
  });

  it('handles CRLF, a BOM and a missing final newline', () => {
    expect(parseDelimited('﻿a,b\r\n1,2\r\n3,4', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('keeps empty cells and skips blank lines', () => {
    expect(parseDelimited('a,b,c\n1,,3\n\n,,\n', ',')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', '3'],
    ]);
  });
});

describe('sniffDelimiter', () => {
  it('finds comma, semicolon, tab and pipe', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(sniffDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(sniffDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
    expect(sniffDelimiter('a|b|c')).toBe('|');
  });

  it('ignores delimiters inside quotes in the header', () => {
    expect(sniffDelimiter('"a,b,c";d;e\n1;2;3')).toBe(';');
  });
});

describe('inferColumnType', () => {
  it('infers narrow types', () => {
    expect(inferColumnType(['1', '2', '-3'])).toBe('number');
    expect(inferColumnType(['1', '2.5'])).toBe('decimal');
    expect(inferColumnType(['true', 'False'])).toBe('checkbox');
    expect(inferColumnType(['2024-01-31', '2023-12-01'])).toBe('date');
    expect(inferColumnType(['2024-02-31'])).toBe('text');
    expect(inferColumnType(['1', 'x'])).toBe('text');
  });

  it('ignores empty cells and keeps leading-zero codes as text', () => {
    expect(inferColumnType(['1', '', '2'])).toBe('number');
    expect(inferColumnType(['007', '12'])).toBe('text');
    expect(inferColumnType(['', ''])).toBe('text');
  });

  it('reads decimal commas only when the delimiter is not a comma', () => {
    expect(inferColumnType(['1,5', '2,25'], ';')).toBe('decimal');
    expect(inferColumnType(['1,5'], ',')).toBe('text');
  });
});

describe('csvToTable', () => {
  const csv =
    'Product,Price,Stock,Active,Added\nBread,2.5,10,true,2024-01-02\nMilk,1.2,,false,2024-02-03\n';

  it('uses the first column as the title and types the rest', () => {
    const table = csvToTable(csv);

    expect(table.titleColumn).toBe('Product');
    expect(table.columns).toEqual([
      { name: 'Price', type: 'decimal' },
      { name: 'Stock', type: 'number' },
      { name: 'Active', type: 'checkbox' },
      { name: 'Added', type: 'date' },
    ]);
    expect(table.rows).toEqual([
      {
        name: 'Bread',
        Price: 2.5,
        Stock: 10,
        Active: true,
        Added: '2024-01-02',
      },
      { name: 'Milk', Price: 1.2, Active: false, Added: '2024-02-03' },
    ]);
    expect(table.totalRows).toBe(2);
    expect(table.skippedRows).toBe(0);
  });

  it('parses semicolon files with decimal commas', () => {
    const table = csvToTable('Item;Cost\nTea;1,5\nCoffee;2,25');

    expect(table.delimiter).toBe(';');
    expect(table.rows[1]).toEqual({ name: 'Coffee', Cost: 2.25 });
  });

  it('skips a numeric first column as title and uses the first text column', () => {
    const table = csvToTable('id,title,qty\n1,Alpha,3\n2,Beta,4');

    expect(table.titleColumn).toBe('title');
    expect(table.columns.map(c => c.name)).toEqual(['id', 'qty']);
    expect(table.rows[0]).toEqual({ name: 'Alpha', id: 1, qty: 3 });
  });

  it('falls back to the first column when nothing is text', () => {
    const table = csvToTable('a,b\n1,2\n3,4');

    expect(table.titleColumn).toBe('a');
    expect(table.columns.map(c => c.name)).toEqual(['a', 'b']);
    expect(table.rows[0]).toEqual({ name: '1', a: 1, b: 2 });
  });

  it('makes headers unique, non-empty and not clash with name', () => {
    const table = csvToTable('Title,name,,Title\nx,y,z,w');

    expect(table.columns.map(c => c.name)).toEqual([
      'name (2)',
      'Column 3',
      'Title (2)',
    ]);
  });

  it('pads short rows, drops extra cells and caps rows', () => {
    const table = csvToTable('a,b\nx\ny,2,extra\nz,3\nw,4', { maxRows: 3 });

    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]).toEqual({ name: 'x' });
    expect(table.totalRows).toBe(4);
    expect(table.skippedRows).toBe(1);
  });

  it('throws on an empty file', () => {
    expect(() => csvToTable('')).toThrow('empty');
  });
});

describe('file helpers', () => {
  it('detects CSV and TSV by mimetype or extension', () => {
    expect(isCsvFile('text/csv', 'x')).toBe(true);
    expect(isCsvFile('application/octet-stream', 'Data.TSV')).toBe(true);
    expect(isCsvFile('text/plain', 'notes.txt')).toBe(false);
    expect(isCsvFile(undefined, undefined)).toBe(false);
  });

  it('names a table after the file', () => {
    expect(tableNameFromFilename('sales 2024.csv')).toBe('sales 2024');
    expect(tableNameFromFilename('plain')).toBe('plain');
  });
});
