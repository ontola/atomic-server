import { useId, useState, type FormEvent, type JSX } from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import {
  InputStyled,
  InputWrapper,
  LabelStyled,
} from '@tomic/ui/components/forms/InputStyles';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import { isAgentAddress } from '../../helpers/agentId';
import { isEmailAddress } from '../Share/EmailInviteInput';
import type { InviteTarget, SharedTarget } from './useInviteTarget';

/**
 * Someone who is not in the list: an Atomic ID assigns at once, an email
 * address goes to the step that says what inviting them does.
 */
export function InviteElsewhere({
  initialAddress,
  invite,
  assigned,
  onPick,
  onInvite,
}: {
  initialAddress: string;
  invite?: InviteTarget;
  assigned: string[];
  onPick: (person: string) => void;
  onInvite: (email: string, target: SharedTarget) => void;
}): JSX.Element {
  const id = useId();
  const [value, setValue] = useState(initialAddress);
  const address = value.trim();
  const isEmail = isEmailAddress(address);
  const isId = isAgentAddress(address);
  const already = isId && includesAgent(assigned, address);
  const shared = isEmail && invite?.kind !== 'blocked' ? invite : undefined;

  const next = (event: FormEvent) => {
    event.preventDefault();
    if (shared) onInvite(address, shared);
    else if (isId && !already) onPick(address);
  };

  return (
    <form onSubmit={next}>
      <LabelStyled htmlFor={id}>Email address or Atomic ID</LabelStyled>
      <Line>
        <InputWrapper>
          <Field
            id={id}
            data-dialog-autofocus
            type='text'
            inputMode='email'
            enterKeyHint='next'
            autoCapitalize='none'
            autoCorrect='off'
            spellCheck={false}
            // Someone else's address, so nothing should fill in the user's own.
            autoComplete='off'
            data-bwignore
            data-1p-ignore
            data-lpignore='true'
            data-form-type='other'
            value={value}
            onChange={event => setValue(event.target.value)}
            onPaste={event => {
              const pasted = event.clipboardData.getData('text').trim();

              if (isAgentAddress(pasted) && !includesAgent(assigned, pasted)) {
                event.preventDefault();
                onPick(pasted);
              }
            }}
          />
        </InputWrapper>
        <Button type='submit' disabled={!shared && (!isId || already)}>
          Next
        </Button>
      </Line>
      {already && <p>This person is already assigned.</p>}
      {isEmail && invite?.kind === 'blocked' && (
        <CannotInvite reason={invite.reason} />
      )}
    </form>
  );
}

export function CannotInvite({
  reason,
}: {
  reason: Extract<InviteTarget, { kind: 'blocked' }>['reason'];
}): JSX.Element {
  switch (reason) {
    case 'part':
      return (
        <p>
          You cannot invite someone by email to one comment or checklist item.
          Share the page with them first, then assign it to them here.
        </p>
      );
    case 'read-only':
      return (
        <p>
          You cannot invite someone here, because you may not edit this. Ask
          someone who can to share the page with them first, then assign it.
        </p>
      );
    case 'personal':
      return (
        <p>
          You cannot invite someone to your personal drive. It would share your
          AI chats, notifications and favourites too. Move this to another drive
          first, then assign it.
        </p>
      );
  }
}

const Line = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.4rem;
`;

const Field = styled(InputStyled)`
  min-width: 0;
`;
