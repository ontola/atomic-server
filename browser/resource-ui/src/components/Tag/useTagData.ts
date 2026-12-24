import { urls, useResource, useString, useTitle } from '@tomic/react';
import { useMemo } from 'react';
import { termLabel } from '../../helpers/termLabel.js';
import { useOptionOverride } from './optionOverrides.js';

/** The tag's raw color + display text, for consumers that render their own
 *  UI around a tag instead of the pill (e.g. a kanban column header). Inside a
 *  table that shows the tag differently, that is what this returns. */
export const useTagData = (subject: string) => {
  const resource = useResource(subject);
  const override = useOptionOverride(subject);
  const [title] = useTitle(resource);
  const [color] = useString(resource, urls.properties.color);
  const [emoji] = useString(resource, urls.properties.emoji);

  const label = override?.name ?? termLabel(subject, title);
  const shownEmoji = override?.emoji ?? emoji;
  const text = shownEmoji ? `${shownEmoji} ${label}` : label;
  const shownColor = override?.color ?? color ?? '#FFFFFF';

  return useMemo(
    () => ({ color: shownColor, label, emoji: shownEmoji, text }),
    [shownColor, label, shownEmoji, text],
  );
};
