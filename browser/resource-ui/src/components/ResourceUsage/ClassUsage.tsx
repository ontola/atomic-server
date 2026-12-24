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

interface ClassUsageProps {
  resource: Resource;
}

export function ClassUsage({ resource }: ClassUsageProps): JSX.Element {
  const { collection: instanceOfClassCollection } = useCollection({
    property: properties.isA,
    value: resource.subject,
  });

  const { collection: classTypeCollection } = useCollection({
    property: properties.classType,
    value: resource.subject,
  });

  const instanceTotal = instanceOfClassCollection.totalMembers;
  const classTypeTotal = classTypeCollection.totalMembers;
  const totalUsage = instanceTotal + classTypeTotal;
  // `1000+` when the server stopped counting.
  const instanceCount = formatMemberCount(
    instanceTotal,
    instanceOfClassCollection.totalMembersIsLowerBound,
  );
  const classTypeCount = formatMemberCount(
    classTypeTotal,
    classTypeCollection.totalMembersIsLowerBound,
  );

  return (
    <Column>
      <ChildrenUsage resource={resource} />
      {totalUsage === 0 && 'No usage of class found.'}
      {instanceTotal > 0 && (
        <UsageCard
          collection={instanceOfClassCollection}
          title={
            <span>
              <strong>{instanceCount}</strong> resources are an instance of{' '}
              {resource.title}
            </span>
          }
        />
      )}
      {classTypeTotal > 0 && (
        <UsageCard
          collection={classTypeCollection}
          title={
            <span>
              <strong>{classTypeCount}</strong> properties have {resource.title}{' '}
              as a classtype.
            </span>
          }
        />
      )}
    </Column>
  );
}
