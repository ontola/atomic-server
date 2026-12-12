import { useArray, useString, core, collections } from '@tomic/react';
import { useState, type JSX } from 'react';

import Markdown from '../../components/datatypes/Markdown';
import { CardInsideFull, CardRow } from '../../components/Card';
import { ResourceInline } from '../ResourceInline';
import { CardViewProps } from './CardViewProps';
import { Button } from '@tomic/ui/components/Button';
import { ResourceCardLayout } from './ResourceCardLayout';
import { styled } from 'styled-components';
import { useQueryTitle } from '@tomic/resource-ui/hooks/useQueryTitle';

const MAX_COUNT = 5;

function CollectionCard({ resource, small }: CardViewProps): JSX.Element {
  const queryTitle = useQueryTitle(resource);
  const [description] = useString(resource, core.properties.description);
  const [members] = useArray(resource, collections.properties.members);
  const [showAll, setShowAll] = useState(false);
  const subjects = showAll ? members : members.slice(0, MAX_COUNT);

  return (
    <ResourceCardLayout resource={resource} alternateTitle={queryTitle}>
      {description && <Markdown text={description} />}
      {!small && subjects.length === 0 && <Empty>No resources</Empty>}
      {!small && subjects.length > 0 && (
        <CardInsideFull>
          {subjects.map(member => (
            <CardRow key={member}>
              <ResourceInline subject={member} />
            </CardRow>
          ))}
          {members.length > MAX_COUNT && (
            <CardRow>
              <Button clean onClick={() => setShowAll(!showAll)}>
                {showAll
                  ? 'show less'
                  : `show ${members.length - MAX_COUNT} more`}
              </Button>
            </CardRow>
          )}
        </CardInsideFull>
      )}
    </ResourceCardLayout>
  );
}

const Empty = styled.span`
  color: ${({ theme }) => theme.colors.textLight};
`;

export default CollectionCard;
