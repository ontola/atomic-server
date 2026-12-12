import { dataBrowser, useNumber } from '@tomic/react';
import { useDocumentText } from '@hooks/useDocumentText';
import { getMeetingPhase } from '../Meeting/meetingLifecycle';
import type { CardViewProps } from './CardViewProps';
import { ResourceCardLayout } from './ResourceCardLayout';

export function DocumentV2Card({
  resource,
  meeting = false,
}: CardViewProps & { meeting?: boolean }) {
  const text = useDocumentText(resource, 300);
  const label = meeting ? (
    <MeetingPhase resource={resource} />
  ) : (
    <span>document</span>
  );

  return (
    <ResourceCardLayout
      resource={resource}
      menuLabel={label}
      showTags={!meeting}
    >
      {text && <div>{text}</div>}
    </ResourceCardLayout>
  );
}

function MeetingPhase({ resource }: CardViewProps) {
  const [startedAt] = useNumber(
    resource,
    dataBrowser.properties.meetingStartedAt,
  );
  const [endedAt] = useNumber(resource, dataBrowser.properties.meetingEndedAt);

  return <span>{getMeetingPhase(startedAt, endedAt)}</span>;
}
