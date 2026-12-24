import type { JSX } from 'react';
import { styled } from 'styled-components';
import {
  contacts,
  sameAgent,
  useCurrentAgent,
  useResource,
  useString,
} from '@tomic/react';
import { isInviteExpired, type TaskInvite } from '../helpers/taskInvites.js';

/**
 * Whether the current agent sent this invite, and then the address it went to.
 * That is in the inviter's private drive, so nobody else's app asks for it.
 */
export function useOwnInvite(invite: TaskInvite): {
  own: boolean;
  address?: string;
} {
  const [me] = useCurrentAgent();
  const own = !!me?.subject && sameAgent(me.subject, invite.by);
  const contact = useResource(own ? invite.contact : undefined);
  const [email] = useString(contact, contacts.properties.email);

  return { own, address: own && email ? email : undefined };
}

/** One line for an open invite to a task. A long address is cut, not wrapped. */
export function InviteLabel({ invite }: { invite: TaskInvite }): JSX.Element {
  const { address } = useOwnInvite(invite);
  const expired = isInviteExpired(invite);

  if (!address)
    return (
      <Line>
        {expired ? <Text>Invite expired</Text> : <Text>Invited</Text>}
      </Line>
    );

  return (
    <Line title={address}>
      <Text>{address}</Text>
      {expired ? <Status>· invite expired</Status> : <Status>· invited</Status>}
    </Line>
  );
}

const Line = styled.span`
  display: flex;
  gap: 0.3em;
  min-width: 0;
  white-space: nowrap;
`;

const Text = styled.span`
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Status = styled.span`
  flex-shrink: 0;
`;
