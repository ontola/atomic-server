import {
  Resource,
  formatMemberCount,
  properties,
  useCollection,
} from '@tomic/react';

import { UsageCard } from './UsageCard.js';

import type { JSX } from 'react';

interface ChildrenUsageProps {
  resource: Resource;
}

export function ChildrenUsage({ resource }: ChildrenUsageProps): JSX.Element {
  const { collection } = useCollection(
    {
      property: properties.parent,
      value: resource.subject,
    },
    { pageSize: 10 },
  );

  if (collection.totalMembers === 0) {
    return <></>;
  }

  // `1000+` when the server stopped counting.
  const total = formatMemberCount(
    collection.totalMembers,
    collection.totalMembersIsLowerBound,
  );

  return (
    <UsageCard
      collection={collection}
      title={
        <span>
          This resource has <strong>{total}</strong> children
        </span>
      }
    />
  );
}
