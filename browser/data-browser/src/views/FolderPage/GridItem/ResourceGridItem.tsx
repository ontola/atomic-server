import { core, dataBrowser, server } from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { createElement } from 'react';
import { styled } from 'styled-components';
import { BasicGridItem } from './BasicGridItem';
import { GridCard, GridItemTitle, GridItemWrapper } from './components';
import { DefaultGridItem } from './DefaultGridItem';
import type { GridItemViewProps } from './GridItemViewProps';
import { ChatRoomGridItem } from './ChatRoomGridItem';
import { DocumentGridItem } from './DocumentGridItem';
import { DocumentV2GridItem } from './DocumentV2GridItem';
import { ErrorBoundary } from '../../ErrorPage';
import { ArticleGridItem } from './ArticleGridItem';
import { FilePreviewThumbnail } from '@tomic/resource-ui/views/File/FilePreviewThumbnail';
import { CommentCountBadge } from '../../../components/CommentCountBadge';

interface ResourceGridItemProps extends GridItemViewProps {
  title: string;
  classSubject?: string;
  classTitle: string;
}

const gridItemMap = new Map<string, React.FC<GridItemViewProps>>([
  [core.classes.class, BasicGridItem],
  [core.classes.property, BasicGridItem],
  [dataBrowser.classes.chatroom, ChatRoomGridItem],
  [dataBrowser.classes.document, DocumentGridItem],
  [dataBrowser.classes.documentV2, DocumentV2GridItem],
  [server.classes.file, FilePreviewThumbnail],
  [dataBrowser.classes.article, ArticleGridItem],
]);

export function ResourceGridItem({
  resource,
  title,
  classSubject,
  classTitle,
}: ResourceGridItemProps) {
  const { subject } = resource;
  const Preview = gridItemMap.get(classSubject ?? '') ?? DefaultGridItem;
  const isFolder = classSubject === dataBrowser.classes.folder;
  const transitionSubject = isFolder ? undefined : subject;

  return (
    <GridItemWrapper as={AtomicLink} clean subject={subject} aria-label={title}>
      <CornerBadge subject={subject} />
      <GridItemTitle subject={transitionSubject} title={title}>
        {title}
      </GridItemTitle>
      {isFolder ? (
        <FolderIcon>
          <ResourceGlyph resource={resource} />
        </FolderIcon>
      ) : (
        <GridCard subject={transitionSubject}>
          <ClassBanner>
            <ResourceGlyph resource={resource} />
            {classSubject && <span>{classTitle}</span>}
          </ClassBanner>
          <ErrorBoundary FallBackComponent={GridItemError}>
            {createElement(Preview, { resource })}
          </ErrorBoundary>
        </GridCard>
      )}
    </GridItemWrapper>
  );
}

const CornerBadge = styled(CommentCountBadge)`
  position: absolute;
  top: 0.5rem;
  right: 0.5rem;
  z-index: 1;
  box-shadow: var(--shadow);
`;

const ClassBanner = styled.div`
  display: flex;
  background-color: ${p => p.theme.colors.bg};
  border-top-left-radius: ${p => p.theme.radius};
  border-top-right-radius: ${p => p.theme.radius};
  align-items: center;
  gap: 0.5rem;
  justify-content: center;
  padding-block: var(--card-banner-padding);
  color: ${p => p.theme.colors.textLight};

  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  span {
    text-transform: capitalize;
  }
`;

const FolderIcon = styled(GridCard)`
  display: grid;
  place-items: center;
  container-type: size;
  color: ${p => p.theme.colors.textLight};
  transition: color 0.1s ease-in-out;

  & > * {
    font-size: 45cqmin;
  }

  ${GridItemWrapper}:hover &,
  ${GridItemWrapper}:focus-visible & {
    color: ${p => p.theme.colors.main};
  }
`;

interface GridItemErrorProps {
  error: Error;
}

const GridItemError: React.FC<GridItemErrorProps> = ({ error }) => {
  return <GridItemErrorWrapper>{error.message}</GridItemErrorWrapper>;
};

const GridItemErrorWrapper = styled.div`
  color: ${p => p.theme.colors.alert};
  text-align: center;
`;
