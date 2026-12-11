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
 * Adds `me` to an Agent list and saves, in one click. Leaves the rest of the
 * list as it is.
 */
export async function assignMe(
  resource: Resource,
  property: string,
  me: string,
): Promise<void> {
  const current = (resource.get(property) as string[] | undefined) ?? [];

  if (includesAgent(current, me)) return;

  await resource.set(property, [...current, me]);
  await resource.save();
}

interface AssignMeButtonProps {
  resource: Resource;
  property: Property;
  me: string | undefined;
}

/**
 * "Assign me" next to an Agent list (like a task's assignees) that does not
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
      await assignMe(resource, property.subject, me);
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
      Assign me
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
