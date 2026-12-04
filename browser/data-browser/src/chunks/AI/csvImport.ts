// @wc-ignore-file
/**
 * Pure CSV/TSV parsing and column-type inference for `import_csv_to_table`.
 * The file's contents never reach the model: the tool parses on the client and
 * only hands a short summary back.
 */

export type CsvColumnType = 'text' | 'number' | 'decimal' | 'checkbox' | 'date';

export interface CsvColumn {
  name: string;
  type: CsvColumnType;
}

export type CsvCell = string | number | boolean;

export interface CsvTable {
  /** Columns other than the title column, in file order. */
  columns: CsvColumn[];
  /** The header the row `name` (title) comes from. */
  titleColumn: string;
  /** Rows keyed by column name, plus `name` for the title. Empty cells are left out. */
  rows: Array<Record<string, CsvCell>>;
  /** Data rows in the file. */
  totalRows: number;
  /** Rows left out because of `maxRows`. */
  skippedRows: number;
  delimiter: string;
}

export const DEFAULT_MAX_ROWS = 1000;

const DELIMITERS = [',', ';', '\t', '|'];

/** The delimiter of a header line, ignoring anything inside quotes. */
export function sniffDelimiter(text: string): string {
  const counts = new Map<string, number>(DELIMITERS.map(d => [d, 0]));
  let inQuotes = false;

  for (const char of text) {
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (char === '\n' || char === '\r')) {
      break;
    } else if (!inQuotes && counts.has(char)) {
      counts.set(char, counts.get(char)! + 1);
    }
  }

  let best = ',';
  let bestCount = 0;

  for (const [delimiter, count] of counts) {
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }

  return best;
}

/** Splits delimited text into rows of cells. Handles quotes, embedded newlines, CRLF and a BOM. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let cellStarted = false;

  const endCell = () => {
    row.push(cell);
    cell = '';
    cellStarted = false;
  };

  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"' && !cellStarted) {
      inQuotes = true;
      cellStarted = true;
    } else if (char === delimiter) {
      endCell();
    } else if (char === '\r') {
      if (source[i + 1] === '\n') i++;
      endRow();
    } else if (char === '\n') {
      endRow();
    } else {
      cell += char;
      cellStarted = true;
    }
  }

  if (cell !== '' || cellStarted || row.length > 0) {
    endRow();
  }

  return rows.filter(r => r.some(c => c.trim() !== ''));
}

const INTEGER = /^-?(0|[1-9]\d*)$/;
const DECIMAL = /^-?(0|[1-9]\d*)?\.\d+$/;
const DECIMAL_COMMA = /^-?(0|[1-9]\d*),\d+$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isDate(value: string): boolean {
  const match = ISO_DATE.exec(value);

  if (!match) return false;

  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));

  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

function isBoolean(value: string): boolean {
  return /^(true|false)$/i.test(value);
}

function parseDecimal(value: string): number {
  return Number(value.replace(',', '.'));
}

/** The narrowest type every non-empty value fits; text when there are none. */
export function inferColumnType(
  values: string[],
  delimiter = ',',
): CsvColumnType {
  const filled = values.map(v => v.trim()).filter(v => v !== '');

  if (filled.length === 0) return 'text';

  const commaDecimals = delimiter !== ',';

  if (filled.every(v => isBoolean(v))) return 'checkbox';
  if (filled.every(v => isDate(v))) return 'date';

  if (filled.every(v => INTEGER.test(v) && Number.isSafeInteger(Number(v)))) {
    return 'number';
  }

  if (
    filled.every(
      v =>
        INTEGER.test(v) ||
        DECIMAL.test(v) ||
        (commaDecimals && DECIMAL_COMMA.test(v)),
    )
  ) {
    return 'decimal';
  }

  return 'text';
}

function convert(value: string, type: CsvColumnType): CsvCell | undefined {
  const trimmed = value.trim();

  if (trimmed === '') return undefined;

  switch (type) {
    case 'number':
      return Number(trimmed);
    case 'decimal':
      return parseDecimal(trimmed);
    case 'checkbox':
      return trimmed.toLowerCase() === 'true';
    case 'date':
      return trimmed;
    default:
      return value;
  }
}

/** Header names that are non-empty, unique, and do not collide with the title key `name`. */
function cleanHeaders(headers: string[], titleIndex: number): string[] {
  const seen = new Set<string>(['name']);

  return headers.map((raw, index) => {
    const base = raw.trim() || `Column ${index + 1}`;

    if (index === titleIndex) {
      seen.add(base.toLowerCase());

      return base;
    }

    let candidate = base;
    let n = 2;

    while (seen.has(candidate.toLowerCase())) {
      candidate = `${base} (${n++})`;
    }

    seen.add(candidate.toLowerCase());

    return candidate;
  });
}

/**
 * Parses CSV/TSV text into a table spec: sniffs the delimiter, infers column
 * types, and takes the first column as the row title unless it is clearly not
 * a title (all numbers, dates or booleans, or mostly empty), in which case the
 * first text column is used, else the title is the first column's value.
 */
export function csvToTable(
  text: string,
  options: { maxRows?: number } = {},
): CsvTable {
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const delimiter = sniffDelimiter(text);
  const parsed = parseDelimited(text, delimiter);

  if (parsed.length === 0) {
    throw new Error('The file is empty.');
  }

  const [headerRow, ...dataRows] = parsed;
  const width = headerRow.length;
  const data = dataRows.map(r => {
    const cells = r.slice(0, width);

    while (cells.length < width) cells.push('');

    return cells;
  });

  const columnValues = headerRow.map((_, c) => data.map(r => r[c]));
  const types = columnValues.map(values => inferColumnType(values, delimiter));

  const suitableTitle = (c: number) => {
    if (types[c] !== 'text') return false;
    const filled = columnValues[c].filter(v => v.trim() !== '').length;

    return data.length === 0 || filled >= data.length / 2;
  };

  let titleIndex = suitableTitle(0)
    ? 0
    : types.findIndex((_, c) => suitableTitle(c));
  // No usable text column: the first column still names the rows.
  const titleFromFirst = titleIndex === -1;

  if (titleFromFirst) titleIndex = 0;

  const names = cleanHeaders(headerRow, titleIndex);
  const kept = names
    .map((name, c) => ({ name, type: types[c], c }))
    .filter(col => titleFromFirst || col.c !== titleIndex);
  const limited = data.slice(0, maxRows);

  const rows = limited.map((cells, i) => {
    const row: Record<string, CsvCell> = {};
    const title = cells[titleIndex].trim();

    row.name = title || String(i + 1);

    for (const col of kept) {
      const value = convert(cells[col.c], col.type);

      if (value !== undefined) row[col.name] = value;
    }

    return row;
  });

  return {
    columns: kept.map(({ name, type }) => ({ name, type })),
    titleColumn: names[titleIndex],
    rows,
    totalRows: data.length,
    skippedRows: Math.max(0, data.length - maxRows),
    delimiter,
  };
}

const CSV_EXTENSIONS = /\.(csv|tsv)$/i;
const CSV_MIME = /^(text\/(csv|tab-separated-values)|application\/csv)$/i;

/** Whether a File's mimetype or filename says it is CSV or TSV. */
export function isCsvFile(mimetype?: string, filename?: string): boolean {
  const type = (mimetype ?? '').split(';')[0].trim();

  return CSV_MIME.test(type) || CSV_EXTENSIONS.test(filename ?? '');
}

/** A table name from a filename: the name without its extension. */
export function tableNameFromFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const name = base.replace(/\.[^.]+$/, '').trim();

  return name || base || 'Imported table';
}
