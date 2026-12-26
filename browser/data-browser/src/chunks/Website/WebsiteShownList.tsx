import { styled } from 'styled-components';
import { ResourceInline } from '@views/ResourceInline';
import type { PublishedItem } from './websiteShown';

/** Things of the drive that a website shows, each as a link. */
export function WebsiteShownList({
  items,
}: {
  items: PublishedItem[];
}): React.JSX.Element {
  return (
    <List>
      {items.map(({ kind, subject, document }) => (
        <li key={`${kind} ${subject}`}>
          <ResourceInline subject={document ?? subject} />{' '}
          <Kind>
            {document ? 'A picture in this document' : kindName(kind)}
          </Kind>
        </li>
      ))}
    </List>
  );
}

function kindName(kind: PublishedItem['kind']): string {
  switch (kind) {
    case 'table':
      return 'Table';
    case 'document':
      return 'Document';
    case 'file':
      return 'Picture';
    case 'name':
      return 'Only the name';
    default:
      return 'Some of its fields';
  }
}

const List = styled.ul`
  max-height: 40vh;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overflow-wrap: anywhere;
  list-style: none;
`;
const Kind = styled.span`
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;
