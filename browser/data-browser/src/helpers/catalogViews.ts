import { core, dataBrowser, type Store } from '@tomic/react';
import type { ViewManifest } from '@tomic/table-page/TablePage/viewCatalog';
import { paths } from '../routes/paths';

/** Always use the local show route, including for same-origin HTTP subjects. */
export function viewReviewUrl(subject: string, view: ViewManifest): string {
  return `${paths.show}?${new URLSearchParams({ subject, addView: view.id })}`;
}

/** Fetch only the host's catalog metadata. Reviewing a view happens on the table. */
export async function catalogViews(url: string): Promise<ViewManifest[]> {
  const { loadExternalViews } =
    await import('@tomic/table-page/TablePage/viewCatalog');

  return loadExternalViews(url);
}

/** Match the same row-class properties as TablePage, without reading any rows. */
export async function compatibleViews(
  store: Store,
  subject: string,
  views: ViewManifest[],
): Promise<ViewManifest[]> {
  const table = await store.getResource(subject);
  const rowClass = table.get(core.properties.classtype);
  if (
    table.error ||
    !table.hasClasses(dataBrowser.classes.table) ||
    typeof rowClass !== 'string'
  )
    return [];

  const [{ loadTableColumns }, { resolveView }, schema] = await Promise.all([
    import('@tomic/table-page/TablePage/tableColumns'),
    import('@tomic/table-page/TablePage/viewCatalog'),
    store.getResource(rowClass),
  ]);
  const { properties } = await loadTableColumns(store, schema);

  return views.filter(
    view => resolveView(view, properties).status === 'compatible',
  );
}
