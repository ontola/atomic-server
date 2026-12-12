import { useMemo } from 'react';
import { styled } from 'styled-components';
import {
  Resource,
  useStore,
  type HistoryAttribution,
  type Version,
} from '@tomic/react';
import {
  ResourceDiff,
  useResourceDiff,
} from '@tomic/resource-ui/components/ResourceDiff/ResourceDiff';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { Card } from '@tomic/ui/components/Card';
import { Column } from '@tomic/ui/components/Row';
import { Tabs } from '@components/Tabs';
import { ResourceCardDefault } from '@views/Card/ResourceCard';
import { extractTextFromNode } from '@hooks/useDocumentText';
import { DocumentChanges } from './DocumentChanges';
import { VersionTitle } from './VersionTitle';

interface VersionDetailsProps {
  subject: string;
  selectedVersion: Version;
  olderVersion?: Version;
  attribution: HistoryAttribution | null;
}

export function VersionDetails({
  subject,
  selectedVersion,
  olderVersion,
  attribution,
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
  // Rich text lives outside the properties map. Never read the live editor
  // for a historical snapshot.
  const text = extractTextFromNode(selectedVersion.containers.get('doc'));
  const previousText = extractTextFromNode(olderVersion?.containers.get('doc'));
  const textChanged = text !== previousText;
  const count = diff.changedProps.length + Number(textChanged);
  const changes = plural(count, ['1 Change', '# Changes']);
  const tabs = [
    { label: changes, value: 'changes' },
    { label: 'Resource', value: 'resource' },
  ];

  return (
    <>
      <VersionTitle version={selectedVersion} attribution={attribution} />
      <VersionCard>
        <Tabs tabs={tabs} label='History'>
          <Card.Content>
            <Tabs.Panel value='changes'>
              <Column>
                {diff.changedProps.length > 0 && <ResourceDiff diff={diff} />}
                {textChanged && (
                  <DocumentChanges before={previousText} after={text} />
                )}
                {count === 0 && <p>No changes to text or properties.</p>}
              </Column>
            </Tabs.Panel>
            <Tabs.Panel value='resource'>
              <ResourceCardDefault resource={selected} readOnly />
              {text && <p>{text}</p>}
            </Tabs.Panel>
          </Card.Content>
        </Tabs>
      </VersionCard>
    </>
  );
}

const VersionCard = styled(Card)`
  overflow: auto;
  flex: 1;
`;
