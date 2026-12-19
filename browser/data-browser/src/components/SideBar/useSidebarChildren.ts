import { useChildren } from '@tomic/react';
import { useState } from 'react';
import { useVisibleChildSubjects } from '../../hooks/useVisibleDriveChildren';

const ROWS = 50;
// One extra visible row proves there's something to reveal on click.
const PAGE_SIZE = ROWS + 1;

/** Page the visible tree, not the raw collection (which includes app data). */
export function useSidebarChildren(
  parent: string | undefined,
  {
    hidden,
    expanded = true,
  }: { hidden?: Set<string>; expanded?: boolean } = {},
) {
  const [page, setPage] = useState({
    parent,
    shown: ROWS,
    limit: PAGE_SIZE,
  });
  const drive = hidden ? parent : undefined;
  const { subjects, loading, hasMore } = useChildren(parent, {
    drive,
    limit: page.limit,
    pageSize: PAGE_SIZE,
  });
  const visible = useVisibleChildSubjects(subjects, { drive, hidden });

  if (page.parent !== parent) {
    setPage({ parent, shown: ROWS, limit: PAGE_SIZE });
  } else if (hasMore && visible.length <= (expanded ? page.shown : 0)) {
    // Hidden children can fill a whole page. A collapsed folder needs just
    // one visible child to enable its caret. Keep the existing rows in place.
    setPage({ ...page, limit: page.limit + PAGE_SIZE });
  }

  return {
    subjects: visible.slice(0, page.shown),
    loading,
    showMore:
      visible.length > page.shown
        ? () => setPage({ ...page, shown: page.shown + ROWS })
        : undefined,
  };
}
