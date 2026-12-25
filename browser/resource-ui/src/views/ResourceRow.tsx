import { resourceTheme } from '../theme.js';
import { urls, useString, useResource, useTitle } from '@tomic/react';
import { ResourceInline } from './ResourceInline/ResourceInline.js';
import { LuCircleAlert } from 'react-icons/lu';
import { styled } from 'styled-components';
import { ResourceGlyph } from '../components/ResourceGlyph.js';
import { AtomicLink } from '../components/AtomicLink.js';
import { queryUrl } from '../helpers/queryUrl.js';
import { useQueryTitle } from '../hooks/useQueryTitle.js';
import { useResourceNavigation } from '../ResourceUIHost.js';
import { useNavigateWithTransition } from '../ResourceUIHost.js';

import type { JSX, MouseEvent, ReactNode } from 'react';

type Props = {
  subject: string;
  clickable?: boolean;
  className?: string;
  selected?: boolean;
  /** Make the title link a tab stop, so the row works from the keyboard. */
  tabbable?: boolean;
  /** Quiet content aligned to the right end of the row. */
  trailing?: ReactNode;
  /** Conversations use their members' names and avatars as the row label. */
  label?: string;
  glyph?: ReactNode;
};

const RootDiv = styled.div<{ $clickable?: boolean }>`
  width: 100%;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  cursor: ${p => (p.$clickable ? 'pointer' : 'default')};
`;

/** Renders a Resource in a single row. Each row is clickable. Used in search preview and various cards showing multiple resources. */
function ResourceRow({
  subject,
  clickable,
  className,
  tabbable,
  trailing,
  label,
  glyph,
}: Props): JSX.Element {
  const resource = useResource(subject);
  const [title] = useTitle(resource);
  let [description] = useString(resource, urls.properties.description);
  const { constructOpenURL } = useResourceNavigation();
  const navigate = useNavigateWithTransition();

  if (resource.loading) {
    return <span about={subject}>Loading...</span>;
  }

  if (resource.error) {
    return (
      <RootDiv
        about={subject}
        className={className}
        title={resource.error.message}
      >
        <IconWrapper>
          <LuCircleAlert aria-hidden />
        </IconWrapper>
        <Content>
          <ResourceRowDescription>
            {resource.isUnauthorized()
              ? 'You don’t have access to this item'
              : 'This item could not be loaded'}
          </ResourceRowDescription>
        </Content>
      </RootDiv>
    );
  }

  const TRUNCATE_LENGTH = 40;

  if (description && description.length >= TRUNCATE_LENGTH) {
    description = description.slice(0, TRUNCATE_LENGTH) + '...';
  }

  const handleClick = (e: MouseEvent) => {
    // The title link navigates on its own.
    if (clickable && !(e.target as Element).closest('a')) {
      navigate(constructOpenURL(subject));
    }
  };

  return (
    <RootDiv
      about={subject}
      className={className}
      onClick={handleClick}
      $clickable={clickable}
    >
      {/* One glyph per row: the custom icon or emoji, else the class icon. */}
      <IconWrapper>
        {glyph ?? <ResourceGlyph resource={resource} />}
      </IconWrapper>
      <Content>
        {label ? (
          clickable ? (
            <AtomicLink subject={subject} untabbable={!tabbable}>
              {label}
            </AtomicLink>
          ) : (
            <b>{label}</b>
          )
        ) : queryUrl(subject) ? (
          <QueryLabel
            subject={subject}
            clickable={clickable}
            tabbable={tabbable}
          />
        ) : clickable ? (
          <ResourceInline
            untabbable={!tabbable}
            subject={subject}
            basic
            hideGlyph
          />
        ) : (
          <b>{title}</b>
        )}
        <ResourceRowDescription>
          {description ? ` - ${description}` : null}
        </ResourceRowDescription>
      </Content>
      {trailing}
    </RootDiv>
  );
}

// Plain rows need no subscriptions to a query's parent or class.
function QueryLabel({ subject, clickable, tabbable }: Props) {
  const title = useQueryTitle({ subject });

  return clickable ? (
    <AtomicLink subject={subject} untabbable={!tabbable}>
      {title}
    </AtomicLink>
  ) : (
    <b>{title}</b>
  );
}

const Content = styled.div`
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const IconWrapper = styled.div`
  flex-shrink: 0;
  font-size: 0.875em;
  display: flex;
  align-items: center;

  /* Only the class icon is quiet; a custom icon or emoji stays as set. */
  & > svg {
    opacity: 0.5;
  }
`;

export const ResourceRowDescription = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  white-space: nowrap;
`;

export { ResourceRow };

export default ResourceRow;
