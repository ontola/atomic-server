import { useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { taskSchema, useStore, useValue, type Resource } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import {
  InviteLabel,
  useOwnInvite,
} from '@tomic/resource-ui/components/InviteLabel';
import {
  isInviteExpired,
  parseTaskInvites,
  type TaskInvite,
} from '@tomic/resource-ui/helpers/taskInvites';
import { removeTaskInvite } from '../../helpers/tasks/inviteTask';
import { Group } from './Group';

/** Who was invited by email and has not accepted yet, and a way to stop them
 * from being assigned. An invite link itself cannot be taken back. */
export function InvitedPeople({
  task,
}: {
  task: Resource;
}): JSX.Element | null {
  const [invited] = useValue(task, taskSchema.properties.invited);
  const invites = parseTaskInvites(invited);
  if (!invites.length) return null;

  return (
    <Group>
      <h2>Invited</h2>
      {invites.map(invite => (
        <Invited key={invite.id} task={task} invite={invite} />
      ))}
      {invites.some(invite => !isInviteExpired(invite)) && (
        <Note>
          If you cancel, accepting no longer assigns this. The link itself keeps
          giving access until it expires.
        </Note>
      )}
    </Group>
  );
}

function Invited({ task, invite }: { task: Resource; invite: TaskInvite }) {
  const store = useStore();
  const { own, address } = useOwnInvite(invite);
  const [busy, setBusy] = useState(false);

  const cancel = async () => {
    setBusy(true);

    try {
      await removeTaskInvite(task, invite.id);

      if (own && address && invite.contact)
        await (await store.getResource(invite.contact)).destroy();
    } catch (error) {
      store.notifyError(error as Error);
      setBusy(false);
    }
  };

  return (
    <Row data-testid='assign-invited'>
      <InviteLabel invite={invite} />
      <Button
        subtle
        disabled={busy}
        aria-label={address ? `Cancel the invite of ${address}` : undefined}
        onClick={cancel}
      >
        Cancel invite
      </Button>
    </Row>
  );
}

const Row = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
  padding: 0.25rem 0.45rem;

  button {
    flex-shrink: 0;
  }
`;

const Note = styled.p`
  margin: 0.25rem 0.45rem 0;
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;
