import { useEffect, useSyncExternalStore, type JSX } from 'react';
import { useDrive, useServerURL } from '@tomic/react';
import { styled } from 'styled-components';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import { useSettings } from '../../helpers/AppSettings';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { serverLabel } from '../../helpers/serverUrl';
import {
  currentDriveServerQuestion,
  subscribeDriveServerQuestion,
  type AskedDriveServer,
} from './driveServerQuestionState';

/** Shows the question of `askDriveServer` for as long as it is about the drive,
 * the person and the server in use. */
export function DriveServerQuestionHost(): JSX.Element | null {
  const asked = useSyncExternalStore(
    subscribeDriveServerQuestion,
    currentDriveServerQuestion,
  );
  const [drive] = useDrive();
  const [server] = useServerURL();
  const { agent } = useSettings();
  const gone =
    !!asked &&
    (asked.question.drive !== drive ||
      asked.question.agent !== agent?.subject ||
      asked.question.current !== server);

  useEffect(() => {
    if (gone) asked.answer('gone');
  }, [gone, asked]);

  if (!asked || gone) return null;

  return <Ask key={asked.id} {...asked} />;
}

function Ask({ question, answer }: AskedDriveServer): JSX.Element {
  const { drive, name, refusedBy, found } = question;
  const title = driveDisplayName(name, drive);
  const host = serverLabel(found);

  return (
    <ConfirmationDialog
      show
      title={`Open this drive on ${host}?`}
      confirmLabel={`Open on ${host}`}
      cancelLabel='Not now'
      onConfirm={() => answer('yes')}
      onCancel={() => answer('no')}
    >
      <Text data-testid='drive-server-question'>
        “{title}” can’t be opened on {serverLabel(refusedBy)}. Its public record
        says it is on <Host>{host}</Host>.
      </Text>
      <Text>
        That server will receive this drive and your changes to it. Only
        continue if you know this server.
      </Text>
    </ConfirmationDialog>
  );
}

const Text = styled.p`
  overflow-wrap: anywhere;
`;

const Host = styled.strong`
  overflow-wrap: anywhere;
`;
