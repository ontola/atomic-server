// @wc-ignore-file
import type { Store } from '@tomic/react';
import { tableTemplate } from '@tomic/table-page/TablePage/tableTemplates';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';

/** A table made from a template by a person: its columns and views, no rows. */
export async function instantiateTableTemplate(
  store: Store,
  catalogId: string,
  name: string,
  rowName: string | undefined,
  target: Parameters<typeof buildTableFromSpec>[2],
) {
  const source = tableTemplate(catalogId);
  if (!source?.spec) throw new Error(`Unknown table template: ${catalogId}`);

  return buildTableFromSpec(
    store,
    { ...source.spec, name, rowName: rowName ?? source.rowName },
    target,
  );
}
