import { core, Datatype } from '@tomic/react';
import { DEFAULT_SIZE_PX } from '@tomic/table';
import type { TableColumn } from './useTableColumns.js';

const NAME_WIDTH = 240;

const WIDTHS: Partial<Record<Datatype, number>> = {
  [Datatype.BOOLEAN]: 100,
  [Datatype.INTEGER]: 100,
  [Datatype.FLOAT]: 100,
  [Datatype.DATE]: 130,
  [Datatype.TIMESTAMP]: 170,
  [Datatype.RESOURCEARRAY]: 160,
  [Datatype.ATOMIC_URL]: 200,
  [Datatype.STRING]: 200,
};

/** The icon, menu button and padding around a heading, and one character. */
const HEADING_CHROME = 100;
const HEADING_CHARACTER = 8.2;

/**
 * How wide a column is until somebody drags it: as wide as its kind of value
 * and its heading need, so a table shows its important columns without
 * scrolling sideways.
 */
export function defaultColumnWidth(
  column: TableColumn,
  heading: string | undefined,
): number {
  // A view's own narrow column, such as a button, has a heading made for it.
  if (column.virtual && !column.derived)
    return column.virtual.width ?? DEFAULT_SIZE_PX;

  // The name is what a row is recognised by.
  if (column.property?.subject === core.properties.name) return NAME_WIDTH;

  const width = column.property
    ? WIDTHS[column.property.datatype]
    : column.virtual?.width;

  if (width === undefined) return DEFAULT_SIZE_PX;
  // A width somebody chose for a computed column.
  if (column.derived?.width) return width;

  const headingWidth =
    HEADING_CHROME + HEADING_CHARACTER * (heading?.length ?? 0);

  return Math.min(Math.max(width, Math.round(headingWidth)), NAME_WIDTH);
}
