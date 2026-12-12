import type { HistoryViewProps } from './HistoryViewProps';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { Title } from '@tomic/resource-ui/components/Title';
import { VersionDetails } from './VersionDetails';
import { VersionScroller } from './VersionScroller';

export function HistoryDesktopView(props: HistoryViewProps) {
  const { resource, isCurrentVersion, onVersionAccept } = props;

  return (
    <>
      <CurrentItem>
        <Column fullHeight>
          <Title resource={resource} prefix='History of' link />
          <VersionDetails {...props} fill />
          <Row>
            <Button onClick={onVersionAccept} disabled={isCurrentVersion}>
              Restore this version
            </Button>
          </Row>
        </Column>
      </CurrentItem>
      <VersionScroller
        persistSelection
        title={`History of ${resource.title}`}
        groupedVersions={props.groupedVersions}
        selectedVersion={props.selectedVersion}
        onSelectVersion={props.onSelectVersion}
        onNextItem={props.onNextVersion}
        onPreviousItem={props.onPreviousVersion}
      />
    </>
  );
}

const CurrentItem = styled.div`
  flex: 1;
  overflow-y: auto;
`;
