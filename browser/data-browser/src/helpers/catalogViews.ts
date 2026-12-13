import {
  core,
  dataBrowser,
  getEffectiveConstraint,
  type Store,
} from '@tomic/react';
import { withConstraint } from '@tomic/resource-ui/helpers/withConstraint';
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

  const schema = await store.getResource(rowClass);
  const properties = [
    core.properties.requires,
    core.properties.recommends,
  ].flatMap(key => {
    const fields = schema.get(key);

    return Array.isArray(fields)
      ? fields.filter(item => typeof item === 'string')
      : [];
  });
  const loaded = await Promise.allSettled(
    properties.map(key => store.getProperty(key)),
  );
  const columns = loaded.flatMap(result =>
    result.status === 'fulfilled'
      ? [
          withConstraint(
            result.value,
            getEffectiveConstraint(store, [rowClass], result.value.subject),
          ),
        ]
      : [],
  );
  const { resolveView } =
    await import('@tomic/table-page/TablePage/viewCatalog');

  return views.filter(
    view => resolveView(view, columns).status === 'compatible',
  );
}
