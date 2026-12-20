import { useState } from 'react';
import { FaRegComment } from 'react-icons/fa6';
import { styled } from 'styled-components';
import {
  dataBrowser,
  useLoroDoc,
  useNumber,
  type DataBrowser,
} from '@tomic/react';
import type { ResourcePageProps } from '../ResourcePage';
import { Button } from '@tomic/ui/components/Button';
import { Row, Column } from '@tomic/ui/components/Row';
import { useFollow } from '../../components/Presence/FollowContext';
import { useRightPanel } from '../../components/RightPanel/RightPanelContext';
import { DocumentEditor } from '../Document/DocumentEditor';
import { MeetingAttendees } from '../../components/Presence/MeetingAttendees';
import { MeetingAudio } from './MeetingAudio';
import { getMeetingPhase } from './meetingLifecycle';

export function MeetingPage({
  resource,
}: ResourcePageProps<DataBrowser.Meeting>): React.JSX.Element {
  const doc = useLoroDoc(resource);
  const [startedAt] = useNumber(
    resource,
    dataBrowser.properties.meetingStartedAt,
  );
  const [endedAt] = useNumber(resource, dataBrowser.properties.meetingEndedAt);
  const { activeMeeting, startMeeting, endMeeting } = useFollow();
  const { openMeetingPanel } = useRightPanel();
  const [changing, setChanging] = useState(false);
  const phase = getMeetingPhase(startedAt, endedAt);
  const leading = activeMeeting === resource.subject;

  async function handleStart() {
    setChanging(true);
    const subject = await startMeeting(undefined, resource.subject);
    openMeetingPanel(subject);
    setChanging(false);
  }

  async function handleEnd() {
    setChanging(true);
    await endMeeting();
    setChanging(false);
  }

  return (
    <DocumentEditor id='meeting-editor' resource={resource} doc={doc}>
      {(title, editor) => (
        <Page>
          <Column gap='0.4rem'>
            <Row gap='0.6rem' center>
              <Phase>{phase}</Phase>
              {phase === 'notes' && (
                <MeetingAttendees subject={resource.subject} />
              )}
            </Row>
            {title}
          </Column>
          <MeetingAudio
            key={resource.subject}
            meeting={resource.stable}
            live={phase === 'notes'}
          >
            <Button subtle onClick={() => openMeetingPanel(resource.subject)}>
              <FaRegComment /> <span>Open chat</span>
            </Button>
            {phase === 'agenda' && (
              <Button onClick={handleStart} disabled={changing}>
                Start meeting
              </Button>
            )}
            {phase === 'notes' && leading && (
              <Button alert onClick={handleEnd} disabled={changing}>
                End meeting
              </Button>
            )}
          </MeetingAudio>
          {editor}
        </Page>
      )}
    </DocumentEditor>
  );
}

const Page = styled(Column)`
  width: min(100%, ${p => p.theme.containerWidthWide});
  margin: auto;
  box-sizing: border-box;
  min-width: 0;
  padding: clamp(1rem, 4vw, ${p => p.theme.size(7)});
  container-type: inline-size;
  gap: ${p => p.theme.size(4)};
`;

const Phase = styled.span`
  color: ${p => p.theme.colors.main};
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
`;
