import { useCanWrite, useResource } from '@tomic/react';
import {
  isItem,
  matchesQuery,
  type MenuItemMinimial,
} from '@tomic/resource-ui/components/Dropdown/index';
import { useSettings } from '../helpers/AppSettings';
import { useQuickCreateShortcuts } from '../components/NewInstanceButton/QuickCreateRow';
import { useNewResourceUI } from '../components/forms/NewForm/useNewResourceUI';
import { useAppMenuItems } from './appMenuItems';
import { PALETTE_MIN_QUERY_LENGTH } from './matchActions';

/** The main window resolves launcher ids against the same available items
 * as the search palette, without a query and using its current drive. */
export function usePaletteItems(query?: string): MenuItemMinimial[] {
  const { drive } = useSettings();
  const driveResource = useResource(drive);
  const canWrite = useCanWrite(driveResource);
  const createResource = useNewResourceUI();
  const shortcuts = useQuickCreateShortcuts();
  const { create, find } = useAppMenuItems();
  const needle = query?.trim().toLowerCase().replace(/\s+/g, ' ');
  if (needle !== undefined && needle.length < PALETTE_MIN_QUERY_LENGTH)
    return [];

  const items = [...create, ...find].filter(
    (item): item is MenuItemMinimial =>
      isItem(item) &&
      !item.header &&
      !item.disabled &&
      (needle === undefined || matchesQuery(item, needle)),
  );

  if (!drive || !canWrite) return items;

  // A noun alone ("meeting") is a search. Require a creation verb so a
  // Return intended for an existing resource never creates a new one.
  const command = needle?.match(/^(?:new|nieuwe?)(?: (.+))?$/);

  for (const { id, title, type, aliases, Icon } of shortcuts) {
    const byTitle =
      needle?.includes(' ') && title.toLowerCase().startsWith(needle);
    const byType =
      command &&
      [id, ...aliases].some(name => name.startsWith(command[1] ?? ''));
    if (needle !== undefined && !byTitle && !byType) continue;

    items.push({
      id: `app-new-${id}`,
      label: title,
      icon: <Icon />,
      onClick: () => createResource(type, drive),
    });
  }

  return items;
}
