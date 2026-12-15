import type { CardViewProps } from './CardViewProps';
import { ResourceCardLayout } from './ResourceCardLayout';
import { FolderContents } from '@views/FolderPage/FolderContents';
import { styled } from 'styled-components';

export function FolderCard({ resource }: CardViewProps) {
  return (
    <ResourceCardLayout
      resource={resource}
      menuLabel={<span>folder</span>}
      showTags
    >
      <TableWrapper>
        <FolderContents basic parent={resource.subject} />
      </TableWrapper>
    </ResourceCardLayout>
  );
}

const TableWrapper = styled.div`
  max-height: 20rem;
  overflow-y: auto;
`;
