import {
  Resource,
  formatMemberCount,
  useCollection,
  properties,
} from '@tomic/react';

import { UsageCard } from './UsageCard.js';
import { Column } from '@tomic/ui/components/Row';
import { ChildrenUsage } from './ChildrenUsage.js';

import type { JSX } from 'react';

interface PropertyUsageProps {
  resource: Resource;
}

export function PropertyUsage({ resource }: PropertyUsageProps): JSX.Element {
  const { collection: instancesWithPropCollection } = useCollection(
    {
      property: resource.subject,
    },
    { pageSize: 10 },
  );

  const { collection: requiresPropCollection } = useCollection(
    {
      property: properties.requires,
      value: resource.subject,
    },
    { pageSize: 10 },
  );

  const { collection: recommendsPropCollection } = useCollection(
    {
      property: properties.recommends,
      value: resource.subject,
    },
    { pageSize: 10 },
  );

  const instanceTotal = instancesWithPropCollection.totalMembers;
  const requiresTotal = requiresPropCollection.totalMembers;
  const recommendsTotal = recommendsPropCollection.totalMembers;
  // `1000+` when the server stopped counting.
  const instanceCount = formatMemberCount(
    instanceTotal,
    instancesWithPropCollection.totalMembersIsLowerBound,
  );

  return (
    <Column>
      <ChildrenUsage resource={resource} />
      {instanceTotal > 0 && (
        <UsageCard
          collection={instancesWithPropCollection}
          title={
            <span>
              <strong>{instanceCount}</strong> resources have a {resource.title}{' '}
              property
            </span>
          }
        />
      )}
      {requiresTotal > 0 && (
        <UsageCard
          collection={requiresPropCollection}
          title={
            <span>
              <strong>{requiresTotal}</strong> classes require this property
            </span>
          }
        />
      )}
      {recommendsTotal > 0 && (
        <UsageCard
          collection={recommendsPropCollection}
          title={
            <span>
              <strong>{recommendsTotal}</strong> classes recommend this property
            </span>
          }
        />
      )}
    </Column>
  );
}
