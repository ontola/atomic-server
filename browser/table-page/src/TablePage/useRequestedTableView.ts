import { dataBrowser, useArray, useString, type Resource } from '@tomic/react';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';

/** The saved View requested before a table extension applies its tab rules. */
export function useRequestedTableView(
  table: Resource,
  viewOverride?: string,
  embedded = false,
) {
  const [defaultViewSubject] = useString(
    table,
    dataBrowser.properties.tableDefaultView,
  );
  const [views] = useArray(table, dataBrowser.properties.tableViews);

  // The active view lives in the URL (`?view=`), so a tab is linkable, survives
  // a reload, and lands in browser history — back/forward moves between views
  // instead of leaving the page. Absent = the table's `default-view` (or the
  // first one) once they load.
  const { search } = useResourceUIHost();
  const activeViewParam = search.view;
  const explicitView = viewOverride ?? (embedded ? undefined : activeViewParam);
  const requested = explicitView ?? defaultViewSubject ?? views[0];

  return {
    requested,
    explicitView,
    activeViewParam,
    defaultViewSubject,
    views,
  };
}
