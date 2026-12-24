import {
  core,
  Datatype,
  getEffectiveConstraint,
  type Property,
  type Store,
} from '@tomic/react';
import { optionSubjects } from '@tomic/resource-ui/helpers/withConstraint';
import type { PasteValue } from '../dataTypeMaps.js';

/**
 * What pasting `data` into a select column should do: its options are named by
 * their label (from a spreadsheet) or their subject (copied from a table).
 * Text that names anything else is skipped, like any text a column cannot
 * read. Undefined when the column has no options, so is no select.
 */
export async function resolveSelectPaste(
  store: Store,
  tableClass: string,
  property: Property,
  data: string,
): Promise<PasteValue | undefined> {
  if (property.datatype !== Datatype.RESOURCEARRAY) return undefined;

  const constraint = getEffectiveConstraint(
    store,
    [tableClass],
    property.subject,
  );
  const options = optionSubjects(constraint);

  if (options.length === 0) return undefined;

  if (data.trim() === '') return { action: 'clear' };

  const byName = new Map<string, string>();

  for (const subject of options) {
    const option = await store.getResource(subject);
    // Same label as the select cell shows: the name, else the shortname.
    const label =
      option.get(core.properties.name) ?? option.get(core.properties.shortname);

    if (label) byName.set(String(label).trim().toLowerCase(), subject);
  }

  options.forEach(subject => byName.set(subject.toLowerCase(), subject));

  const find = (text: string) => byName.get(text.trim().toLowerCase());
  // The whole text first: a label can contain a comma itself.
  const whole = find(data);
  const picked = whole ? [whole] : data.split(',').map(find);

  if (
    !picked.every(subject => subject !== undefined) ||
    picked.length > (constraint.maxItems ?? Infinity)
  ) {
    return { action: 'skip' };
  }

  return { action: 'set', value: Array.from(new Set(picked)) };
}
