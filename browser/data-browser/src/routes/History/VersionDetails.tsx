import { useMemo } from 'react';
import { styled } from 'styled-components';
import { Resource, useStore, type Version } from '@tomic/react';
import {
  ResourceDiff,
  useResourceDiff,
} from '@tomic/resource-ui/components/ResourceDiff/ResourceDiff';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { Card } from '@tomic/ui/components/Card';
import { Tabs } from '@components/Tabs';
import { ResourceCardDefault } from '@views/Card/ResourceCard';
import type { HistoryViewProps } from './HistoryViewProps';
import { VersionTitle } from './VersionTitle';

type VersionDetailsProps = Pick<
  HistoryViewProps,
  'resource' | 'selectedVersion' | 'olderVersion' | 'attribution'
> & { fill?: boolean };

export function VersionDetails({
  resource: { subject },
  selectedVersion,
  olderVersion,
  attribution,
  fill,
}: VersionDetailsProps) {
  const store = useStore();
  const { selected, previous } = useMemo(() => {
    // Keep historical values separate from the live resource in the store.
    function snapshot(version: Version) {
      const copy = new Resource(subject);
      copy.setStore(store);
      copy.applyHydratedValues(version.propvals);

      return copy;
    }

    return {
      selected: snapshot(selectedVersion),
      previous: olderVersion && snapshot(olderVersion),
    };
  }, [store, subject, selectedVersion, olderVersion]);
  const diff = useResourceDiff(previous, selected);
  const changes = plural(diff.changedProps.length, ['1 Change', '# Changes']);
  const tabs = [
    { label: changes, value: 'changes' },
    { label: 'Resource', value: 'resource' },
  ];

  return (
    <>
      <VersionTitle version={selectedVersion} attribution={attribution} />
      <VersionCard $fill={fill}>
        <Tabs tabs={tabs} label='History'>
          <Card.Content>
            <Tabs.Panel value='changes'>
              <ResourceDiff diff={diff} />
            </Tabs.Panel>
            <Tabs.Panel value='resource'>
              <ResourceCardDefault resource={selected} />
            </Tabs.Panel>
          </Card.Content>
        </Tabs>
      </VersionCard>
    </>
  );
}

const VersionCard = styled(Card)<{ $fill?: boolean }>`
  overflow: auto;
  ${p => p.$fill && 'flex: 1;'}
`;
