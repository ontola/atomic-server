import { Resource } from '@tomic/react';
import { FC, PropsWithChildren } from 'react';
import { styled } from 'styled-components';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { type ViewTransitionProps } from '../../helpers/ViewTransitionProps';
import {
  PAGE_TITLE_TRANSITION_TAG,
  transitionName,
} from '../../helpers/transitionName';
import { ResourceGlyph } from '../../components/ResourceGlyph';
import { Row } from '@tomic/ui/components/Row';

interface ResourceCardTitleProps {
  resource: Resource;
  alternateTitle?: string;
  /** Off keeps `children` next to a long title on a narrow card. */
  wrapItems?: boolean;
}

export const ResourceCardTitle: FC<
  PropsWithChildren<ResourceCardTitleProps>
> = ({ resource, children, alternateTitle, wrapItems = true }) => {
  const title = alternateTitle ?? resource.title;

  return (
    <TitleRow center gap='1ch' justify='space-between' wrapItems={wrapItems}>
      <TitleAndIcon center gap='1ch'>
        <ResourceGlyph resource={resource} />
        <TitleLink subject={resource.subject}>
          <Title subject={resource.subject}>
            {title.trim() || resource.subject}
          </Title>
        </TitleLink>
      </TitleAndIcon>
      {children}
    </TitleRow>
  );
};

const TitleAndIcon = styled(Row)`
  min-width: 0;
  max-width: 100%;
`;

const TitleLink = styled(AtomicLink)`
  /* Firefox treats a block heading inside an inline <a> as an IB split and
     reports a duplicate view-transition-name, skipping the whole page
     transition. https://bugzilla.mozilla.org/show_bug.cgi?id=1999336 */
  display: inline-block;
  min-width: 0;
`;

const Title = styled.h2<ViewTransitionProps>`
  font-size: 1.4rem;
  margin: 0;
  ${props => transitionName(PAGE_TITLE_TRANSITION_TAG, props.subject)};
  overflow-wrap: anywhere;
`;

const TitleRow = styled(Row)`
  max-width: 100%;
  overflow: hidden;
  color: ${({ theme }) => theme.colors.textLight};

  svg {
    min-width: 1em;
  }
`;
