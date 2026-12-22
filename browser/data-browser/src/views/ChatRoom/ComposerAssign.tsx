import { FaUserPlus, FaXmark } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { displayShortcut, shortcuts } from '../../actions/shortcuts';
import { Chip, DueDateChip } from '../../components/DueDateChip';
import type { AssignCommand } from '../../helpers/assignCommand';

/**
 * Above the composer while the message has `/assign` in it: who it is
 * assigned to, its due date, and a cross to cancel (Escape does the same).
 */
export function AssignBar({
  command,
  due,
  onDueChange,
  onCancel,
}: {
  command: AssignCommand;
  due: string | undefined;
  onDueChange: (due: string | undefined) => void;
  onCancel: () => void;
}): React.JSX.Element {
  return (
    <Bar data-testid='composer-assign'>
      <Chip as='span' data-testid='composer-assign-chip'>
        <FaUserPlus aria-hidden />
        {command.labels.length > 0 ? (
          <span>Assign to {command.labels.join(', ')}</span>
        ) : (
          <Muted>Assign to… type @ and a name</Muted>
        )}
        <Cancel
          type='button'
          aria-label='Cancel assigning'
          title='Cancel assigning [esc]'
          onClick={onCancel}
        >
          <FaXmark aria-hidden />
        </Cancel>
      </Chip>
      <DueDateChip value={due} onChange={onDueChange} />
    </Bar>
  );
}

/** The one command there is, offered while `/as…` is typed. */
export function CommandHint({
  onPick,
}: {
  onPick: () => void;
}): React.JSX.Element {
  return (
    <Hint
      type='button'
      data-testid='composer-command-hint'
      // Keep the caret in the composer.
      onMouseDown={e => e.preventDefault()}
      onClick={onPick}
    >
      <code>/assign</code>
      <span>Assign this message to someone</span>
      <Key>{displayShortcut(shortcuts.menu)}</Key>
    </Hint>
  );
}

const Bar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding-bottom: 0.35rem;
`;

const Muted = styled.span`
  color: ${p => p.theme.colors.textLight};
`;

const Cancel = styled.button`
  display: inline-flex;
  align-items: center;
  margin-inline-start: 0.2rem;
  padding: 0;
  border: none;
  background: none;
  color: ${p => p.theme.colors.textLight};
  cursor: pointer;

  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.text};
  }
`;

const Hint = styled.button`
  position: absolute;
  bottom: 100%;
  left: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  margin-bottom: 0.25rem;
  padding: 0.4rem 0.6rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  box-shadow: ${p => p.theme.boxShadowSoft};
  color: ${p => p.theme.colors.text};
  font: inherit;
  font-size: 0.875rem;
  cursor: pointer;
`;

const Key = styled.kbd`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.75rem;
`;
