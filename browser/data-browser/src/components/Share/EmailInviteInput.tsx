import { useRef, type JSX } from 'react';
import { agentPublicKey, isAgentSubject, sameAgent } from '@tomic/react';
import { styled } from 'styled-components';
import { FaXmark } from 'react-icons/fa6';
import { AgentAvatar } from '../Presence/AgentAvatar';
import { useShareAgentName } from './useShareAgentName';
import { RoleSwitch, type ShareRole } from './RoleSelect';

/** Loose on purpose: the server decides, this only catches typos early. */
const isEmailAddress = (value: string): boolean =>
  /^[^\s@,;<>:]+@[^\s@,;<>:]+\.[^\s@,;<>:]+$/.test(value);

const SEPARATORS = /[\s,;]+/;

function AgentRecipient({ subject }: { subject: string }) {
  const label = useShareAgentName(subject);

  return (
    <>
      <AgentAvatar agentSubject={subject} size='1.5rem' />
      <ChipLabel>{label}</ChipLabel>
    </>
  );
}

/** The agent picker accepts both schemes. For a grant, also require a
 * complete 32-byte public key, not a prefix or a link into a profile. */
function isAgentId(value: string) {
  return (
    isAgentSubject(value) &&
    !/[?#]/.test(value) &&
    /^[A-Za-z0-9_+/-]{43}=?$/.test(agentPublicKey(value) ?? '')
  );
}

export function parseRecipients(values: string[], allowEmail: boolean) {
  const recipients: string[] = [];
  const invalid: string[] = [];
  const agents: string[] = [];
  const emails: string[] = [];

  for (const value of values) {
    if (!value) continue;

    if (isAgentId(value)) {
      if (!agents.some(other => sameAgent(other, value))) {
        recipients.push(value);
        agents.push(value);
      }
    } else if (allowEmail && isEmailAddress(value)) {
      const email = value.toLowerCase();

      if (!emails.includes(email)) {
        recipients.push(email);
        emails.push(email);
      }
    } else {
      invalid.push(value);
    }
  }

  return { recipients, invalid, agents, emails };
}

interface EmailInviteInputProps {
  recipients: string[];
  onRecipientsChange: (recipients: string[]) => void;
  allowEmail: boolean;
  draft: string;
  onDraftChange: (draft: string) => void;
  role: ShareRole;
  onRoleChange: (role: ShareRole) => void;
  disabled?: boolean;
}

/**
 * Turns each email address or Atomic ID into a removable chip. Enter,
 * comma, space and leaving the field all commit what was typed; Backspace in
 * an empty field takes the last chip back. Pasting a list works too.
 */
export function EmailInviteInput({
  recipients,
  onRecipientsChange,
  allowEmail,
  draft,
  onDraftChange,
  role,
  onRoleChange,
  disabled,
}: EmailInviteInputProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const label = allowEmail
    ? 'Add people by email or Atomic ID'
    : 'Add people by Atomic ID';

  /** Leave every invalid token in the field for correction. */
  const commit = (text: string, keepLast: boolean): string => {
    const parts = text.split(SEPARATORS);
    const rest = keepLast ? (parts.pop() ?? '') : '';
    const { recipients: next, invalid } = parseRecipients(
      [...recipients, ...parts],
      allowEmail,
    );
    if (next.length !== recipients.length) onRecipientsChange(next);

    return [...invalid, rest].filter(Boolean).join(' ');
  };

  // A single-line input strips line breaks before onChange can split a list.
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;

    e.preventDefault();
    const { selectionStart, selectionEnd } = e.currentTarget;
    const value =
      draft.slice(0, selectionStart ?? draft.length) +
      text +
      draft.slice(selectionEnd ?? draft.length);
    onDraftChange(commit(value, false));
  };

  const handleChange = (value: string) => {
    onDraftChange(SEPARATORS.test(value) ? commit(value, true) : value);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && draft.trim()) {
      e.preventDefault();
      onDraftChange(commit(draft, false));
    } else if (e.key === 'Backspace' && draft === '' && recipients.length > 0) {
      e.preventDefault();
      onDraftChange(recipients[recipients.length - 1]);
      onRecipientsChange(recipients.slice(0, -1));
    }
  };

  const remove = (recipient: string) => {
    onRecipientsChange(recipients.filter(e => e !== recipient));
    inputRef.current?.focus();
  };

  /**
   * Clicking the empty part of the field focuses the input, like a textbox.
   * Clicks on the controls inside it (the role switch, the chip buttons, the
   * input itself) are left alone: moving focus away from a native select right
   * after it opened blurs it, which closes its option list again.
   */
  const handleFieldClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest('label, button, input')) return;

    inputRef.current?.focus();
  };

  return (
    <Field onClick={handleFieldClick}>
      {recipients.map(recipient => (
        <Chip key={recipient} title={recipient}>
          {isAgentSubject(recipient) ? (
            <AgentRecipient subject={recipient} />
          ) : (
            <ChipLabel>{recipient}</ChipLabel>
          )}
          <ChipRemove
            type='button'
            disabled={disabled}
            aria-label={`Remove ${recipient}`}
            onClick={e => {
              e.stopPropagation();
              remove(recipient);
            }}
          >
            <FaXmark />
          </ChipRemove>
        </Chip>
      ))}
      <Input
        ref={inputRef}
        type='text'
        autoCapitalize='none'
        autoCorrect='off'
        spellCheck={false}
        // These are other people's addresses, not the user's own, so
        // neither the browser nor a password manager should fill them in.
        autoComplete='off'
        data-bwignore
        data-1p-ignore
        data-lpignore='true'
        data-form-type='other'
        disabled={disabled}
        aria-label={label}
        placeholder={recipients.length === 0 ? label : undefined}
        value={draft}
        onChange={e => handleChange(e.target.value)}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
        onBlur={() => draft.trim() && onDraftChange(commit(draft, false))}
        data-test='share-email-input'
      />
      <RoleSwitch
        value={role}
        onChange={onRoleChange}
        aria-label='Role for invited people'
        disabled={disabled}
      />
    </Field>
  );
}

const Field = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem 0.25rem;
  min-height: 3.2rem;
  padding: 0.4rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg};
  cursor: text;
  transition: border-color 100ms ease-in-out;

  & > :last-child {
    margin-inline-start: auto;
  }

  &:hover {
    border-color: ${p => p.theme.colors.textLight2};
  }

  &:focus-within {
    border-color: ${p => p.theme.colors.main};
    box-shadow: 0 0 0 1px ${p => p.theme.colors.main};
  }
`;

const Chip = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  max-width: 100%;
  padding: 0.2rem;
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.mainSelectedBg};
  color: ${p => p.theme.colors.mainSelectedFg};
  font-size: 0.9rem;
`;

const ChipLabel = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:first-child {
    padding-inline-start: 0.4rem;
  }
`;

const ChipRemove = styled.button`
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 1.3rem;
  height: 1.3rem;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: none;
  color: inherit;
  cursor: pointer;
  font-size: 0.75rem;

  &:hover,
  &:focus-visible {
    background-color: ${p => p.theme.colors.bg};
  }
`;

const Input = styled.input`
  flex: 1 1 0.5rem;
  min-width: 0;
  height: 2rem;
  padding: 0 0.2rem;
  border: none;
  outline: none;
  background: transparent;
  color: ${p => p.theme.colors.text};
  font: inherit;
  font-size: 1rem;

  /* Let the role switch wrap before it clips the placeholder. */
  &:first-child {
    flex-basis: 17rem;
  }

  &:not(:first-child):not([value='']) {
    flex-basis: 8rem;
  }

  &::placeholder {
    color: ${p => p.theme.colors.textLight};
  }
`;
