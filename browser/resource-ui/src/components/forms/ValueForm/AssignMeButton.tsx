import { useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { FaUserPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';
import type { Property, Resource } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import {
  includesAgent,
  offersAssignMe,
} from '../../../helpers/agentChoices.js';

/**
 * Adds `agent` to an Agent list (such as a task's assignees) and saves. Leaves
 * the rest of the list as it is.
 */
export async function assignAgent(
  resource: Resource,
  property: string,
  agent: string,
): Promise<void> {
  const current = (resource.get(property) as string[] | undefined) ?? [];

  if (includesAgent(current, agent)) return;

  await resource.set(property, [...current, agent]);
  await resource.save();
}

interface AssignMeButtonProps {
  resource: Resource;
  property: Property;
  me: string | undefined;
}

/**
 * "Assign to me" next to an Agent list (like a task's assignees) that does not
 * name you yet. Nothing when it does, or when the list is not for people.
 */
export function AssignMeButton({
  resource,
  property,
  me,
}: AssignMeButtonProps): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const value = resource.get(property.subject) as string[] | undefined;

  if (!me || !offersAssignMe(property) || includesAgent(value, me)) {
    return null;
  }

  const handleClick = async () => {
    setBusy(true);

    try {
      await assignAgent(resource, property.subject, me);
    } catch (e) {
      toast.error((e as Error).message);
    }

    setBusy(false);
  };

  return (
    <StyledButton
      ghost
      disabled={busy}
      data-test='assign-me'
      onClick={handleClick}
    >
      <FaUserPlus aria-hidden />
      Assign to me
    </StyledButton>
  );
}

const StyledButton = styled(Button)`
  && {
    flex-shrink: 0;
    white-space: nowrap;
    /* As tall as the line, so the row does not grow. */
    padding-block: 0;
    line-height: inherit;
  }
`;
