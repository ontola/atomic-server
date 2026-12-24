import { useStore } from '@tomic/react';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import { styled } from 'styled-components';
import { forgetPeerLink } from '../../helpers/browserPeerSync';
import { useForgetDrive } from '../../hooks/useForgetDrive';

export type ForgettableDrive = {
  subject: string;
  /** When it is known here. */
  name?: string;
};

/**
 * Asks before taking drives off the person's list, with the name and address
 * of each: the list can be the only place that has the address.
 * Mount it only while it is open: the hooks behind it look up the person's
 * own drive.
 */
export function ForgetDrivesDialog({
  drives,
  onClose,
}: {
  drives: ForgettableDrive[];
  onClose: () => void;
}) {
  const store = useStore();
  const forget = useForgetDrive();
  const count = drives.length;

  const remove = () => {
    const subjects = drives.map(({ subject }) => subject);
    forget(subjects);
    subjects.forEach(subject => forgetPeerLink(store, subject));
  };

  return (
    <ConfirmationDialog
      show
      title={
        count === 1
          ? 'Remove this drive from your list?'
          : `Remove ${count} drives from your list?`
      }
      confirmLabel='Remove from my list'
      onConfirm={remove}
      bindShow={show => {
        if (!show) onClose();
      }}
    >
      <p>
        {count === 1
          ? 'Only the entry in your list goes. Nothing in the drive is deleted.'
          : 'Only the entries in your list go. Nothing in the drives is deleted.'}
      </p>
      <List data-testid='forget-drives'>
        {drives.map(({ subject, name }) => (
          <li key={subject}>
            {name || subject}
            {name && <Address>{subject}</Address>}
          </li>
        ))}
      </List>
    </ConfirmationDialog>
  );
}

const List = styled.ul`
  max-height: 40vh;
  overflow-y: auto;
  margin-bottom: 0;
  overflow-wrap: anywhere;
`;

const Address = styled.span`
  display: block;
  font-size: 0.875rem;
  color: ${p => p.theme.colors.textLight};
`;
