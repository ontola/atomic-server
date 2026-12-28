import { dueProperty, readRoutine } from '@tomic/lib';
import { taskSchema, type Property, type Resource } from '@tomic/react';

/** The property that a value for this column is written to. Undefined when the
 * column cannot be changed for this row: see `dueProperty`. */
export function writtenProperty(
  row: Resource,
  { subject }: Property,
): string | undefined {
  return subject === taskSchema.properties.dueDate
    ? dueProperty(readRoutine(row).plan)
    : subject;
}
