import type { JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { styled, type RuleSet, css } from 'styled-components';
import { paths } from '../../routes/paths';
import { SideBarItem } from './SideBarItem';
import { IconSlot } from './SideBarMenuItem';
import { SideBarIconButton } from './SideBarPanel';
import {
  getSyncIcon,
  getSyncLabel,
  hasSyncWarning,
  useSyncActivity,
} from './syncStatus';

/** Where it stands: a row of the sidebar's list, a line in a menu, a line on
 * a page, or only the icon. */
type Place = 'sidebar' | 'menu' | 'page' | 'icon';

/** The icon and the words for the sync status, without the link. */
export function SyncStatus(): JSX.Element {
  const activity = useSyncActivity();

  return (
    <>
      <IconSlot aria-hidden>{getSyncIcon(activity)}</IconSlot>
      <Label>{getSyncLabel(activity)}</Label>
    </>
  );
}

/**
 * The sync status, the same wherever the app shows it: the icon, the words and
 * the colour of what is going on, and a way to the Sync settings that explain
 * it.
 */
export function SyncStatusLink({
  place = 'page',
  onNavigate,
}: {
  place?: Place;
  /** To close the menu or sidebar this is in. */
  onNavigate?: () => void;
}): JSX.Element {
  const activity = useSyncActivity();
  const label = getSyncLabel(activity);
  const target = {
    to: paths.sync,
    // The warning icon leads to the banner that explains it.
    hash: hasSyncWarning(activity)
      ? /* @wc-ignore */ 'sync-problem'
      : undefined,
    onClick: onNavigate,
  };

  if (place === 'icon') {
    const title = activity.state === 'busy' ? label : `Sync: ${label}`;

    return (
      <SyncIconLink
        // Not `as`: that would replace the button and its styles.
        forwardedAs={Link}
        {...target}
        color='textLight'
        title={title}
        aria-label={title}
        data-testid='sidebar-sync-button'
      >
        {getSyncIcon(activity)}
      </SyncIconLink>
    );
  }

  return (
    <div role='status'>
      <StatusLink
        as={Link}
        {...target}
        $place={place}
        title='Open the sync settings'
        data-testid='sync-status'
      >
        <SyncStatus />
      </StatusLink>
    </div>
  );
}

const Label = styled.span`
  flex: 1;
  min-width: 0;
`;

/** Lines the icon up with the icons around it. */
const placing: Partial<Record<Place, RuleSet>> = {
  // The inset and the icon column of a menu item, so the labels line up too.
  menu: css`
    padding: 0.4rem 1rem;
    border-radius: 0;
    & > span:first-child {
      width: 1em;
      margin-inline-end: 0.1rem;
    }
  `,
  page: css`
    display: inline-flex;
  `,
};

const StatusLink = styled(SideBarItem)<{ $place: Place }>`
  font-size: ${p => (p.$place === 'sidebar' ? 'inherit' : '0.875rem')};
  ${p => placing[p.$place]}
`;

const SyncIconLink = styled(SideBarIconButton)`
  --button-padding: 0.3em;
`;
