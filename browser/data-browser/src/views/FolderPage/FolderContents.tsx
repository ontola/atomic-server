import {
  core,
  useArray,
  useChildren,
  useCreatedAt,
  useResource,
  useResourceSnapshot,
  useTitle,
  type Resource,
} from '@tomic/react';
import { styled } from 'styled-components';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { CommitDetail } from '../../components/CommitDetail';
import { CommentCountBadge } from '../../components/CommentCountBadge';
import { ResourceGridItem } from './GridItem/ResourceGridItem';

interface FolderLayout {
  grid?: boolean;
  /** Folder cards omit the creation date. */
  basic?: boolean;
}

export function FolderContents({
  parent,
  grid,
  basic,
}: FolderLayout & { parent: string }) {
  // Newly created children set their parent, not the legacy subResources array.
  const { subjects, loading } = useChildren(parent);

  if (!loading && subjects.length === 0) {
    return <Empty>No resources</Empty>;
  }

  const items = subjects.map(subject => (
    <FolderItem key={subject} subject={subject} grid={grid} basic={basic} />
  ));

  if (grid) return <Grid aria-busy={loading}>{items}</Grid>;

  return (
    <StyledTable data-test='folder-list' aria-busy={loading}>
      <thead>
        <tr>
          <th>
            <TitleHeaderWrapper>Title</TitleHeaderWrapper>
          </th>
          <ClassCell as='th'>Class</ClassCell>
          {!basic && <AlignRight as='th'>Created</AlignRight>}
        </tr>
      </thead>
      <tbody>{items}</tbody>
    </StyledTable>
  );
}

function FolderItem({
  subject,
  grid,
  basic,
}: FolderLayout & { subject: string }) {
  const { resource, loading } = useResourceSnapshot(subject);
  const [title] = useTitle(resource);
  const [classes] = useArray(resource, core.properties.isA);
  const classSubject = classes[0];
  const [classTitle] = useTitle(useResource(classSubject));

  if (grid) {
    if (loading) return <LoaderBlock />;

    return (
      <ResourceGridItem
        resource={resource}
        title={title}
        classSubject={classSubject}
        classTitle={classTitle}
      />
    );
  }

  return (
    <TableRow>
      <td>
        <TitleWrapper>
          <ResourceGlyph resource={resource} />
          <AtomicLink subject={subject}>{title}</AtomicLink>
          <CommentCountBadge subject={subject} />
        </TitleWrapper>
      </td>
      <ClassCell>
        {classSubject && (
          <AtomicLink subject={classSubject}>{classTitle}</AtomicLink>
        )}
      </ClassCell>
      {!basic && <Created resource={resource} />}
    </TableRow>
  );
}

function Created({ resource }: { resource: Resource }) {
  const createdAt = useCreatedAt(resource);

  return (
    <AlignRight>
      <CommitDetail short createdAt={createdAt} />
    </AlignRight>
  );
}

const Empty = styled.span`
  color: ${p => p.theme.colors.textLight};
`;

const Grid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(13rem, 100%), 1fr));
  gap: 1.5rem;

  @container (max-width: 29rem) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  > ${LoaderBlock} {
    height: auto;
    aspect-ratio: 1;
  }
`;

const StyledTable = styled.table`
  --icon-width: 1rem;
  --icon-title-spacing: 1rem;
  --cell-padding: 0.4rem;
  text-align: left;
  overflow-wrap: anywhere;
  border-collapse: collapse;
  width: 100%;
  th {
    padding: 0 var(--cell-padding) 1rem;
  }

  td,
  th {
    border: none !important;
  }
`;

const TitleWrapper = styled.div`
  display: flex;
  align-items: center;
  gap: var(--icon-title-spacing);

  & > svg {
    flex-shrink: 0;
    width: var(--icon-width);
    color: ${p => p.theme.colors.textLight};
  }
`;

const TitleHeaderWrapper = styled.span`
  margin-inline-start: calc(var(--icon-width) + var(--icon-title-spacing));
`;

const AlignRight = styled.td`
  text-align: right;
`;

const TableRow = styled.tr`
  &:nth-child(odd) {
    td {
      background-color: ${p => p.theme.colors.bg1};
    }

    td:first-child {
      border-top-left-radius: ${p => p.theme.radius};
      border-bottom-left-radius: ${p => p.theme.radius};
    }

    td:last-child {
      border-top-right-radius: ${p => p.theme.radius};
      border-bottom-right-radius: ${p => p.theme.radius};
    }
  }

  td {
    padding: var(--cell-padding);
  }
`;

const ClassCell = styled.td`
  a {
    color: ${p => p.theme.colors.textLight};
  }

  @container (max-width: 500px) {
    display: none;
  }
`;
