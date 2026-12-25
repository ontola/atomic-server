import { useEffect, useRef, useState } from 'react';
import { FaCalendarDays, FaXmark } from 'react-icons/fa6';
import { css, styled } from 'styled-components';
import { formatDueDate } from '../helpers/tasks/myTasks';

interface DueDateChipProps {
  /** The date a repeating task opens again, not a deadline. */
  again?: boolean;
  /** `YYYY-MM-DD`, or undefined for no date. */
  value: string | undefined;
  /** Undefined clears the date. Leave out to only show it. */
  onChange?: (value: string | undefined) => void;
  /** Hide the "Add date" button until the parent is hovered or focused
   *  (the parent's CSS reveals `[data-empty]`). */
  subtleWhenEmpty?: boolean;
}

/**
 * A due date as a small chip: "Due 16 Dec". Pressing it swaps in the native
 * date input to change it; the cross clears it. Without a date, an "Add
 * date" button does the same. Used by the chat composer (`/assign`) and an
 * assigned comment.
 */
export function DueDateChip({
  value,
  onChange,
  again,
  subtleWhenEmpty = false,
}: DueDateChipProps): React.JSX.Element | null {
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    input?.focus();

    // Open the calendar at once where the browser can; the input itself
    // stays usable where it can not.
    try {
      input?.showPicker?.();
    } catch {
      // Not allowed without a user gesture, or not supported.
    }
  }, [editing]);

  if (!onChange) {
    return value ? (
      <Chip as='span' data-testid='due-date-chip'>
        <FaCalendarDays aria-hidden />
        <DueLabel date={formatDueDate(value)} again={again} />
      </Chip>
    ) : null;
  }

  if (editing) {
    return (
      <DateInput
        ref={inputRef}
        type='date'
        aria-label='Due date'
        data-testid='due-date-input'
        value={value ?? ''}
        onChange={e => {
          const next = e.target.value;

          if (next) {
            onChange(next);
            setEditing(false);
          }
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={e => {
          if (e.key === 'Escape' || e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
          }
        }}
      />
    );
  }

  if (!value) {
    return (
      <Chip
        type='button'
        data-empty={subtleWhenEmpty || undefined}
        data-testid='due-date-add'
        onClick={() => setEditing(true)}
      >
        <FaCalendarDays aria-hidden />
        Add date
      </Chip>
    );
  }

  return (
    <Group>
      <Chip
        type='button'
        data-testid='due-date-chip'
        title='Change the due date'
        onClick={() => setEditing(true)}
      >
        <FaCalendarDays aria-hidden />
        Due {formatDueDate(value)}
      </Chip>
      <Remove
        type='button'
        aria-label='Remove due date'
        title='Remove due date'
        onClick={() => onChange(undefined)}
      >
        <FaXmark aria-hidden />
      </Remove>
    </Group>
  );
}

export function DueLabel({ date, again }: { date: string; again?: boolean }) {
  return again ? <>Again on {date}</> : <Due data-date={date}>Due {date}</Due>;
}

const Due = styled.span``;

/** Shows a due date without the word, where the line has no room for it. The
 * text itself stays, for screen readers and because its order is translated. */
export const shortDueLabel = css`
  ${Due} {
    display: inline-flex;
    align-items: center;
    font-size: 0;

    &::after {
      content: attr(data-date);
      content: attr(data-date) / '';
      font-size: 0.8rem;
    }
  }
`;

const Group = styled.span`
  display: inline-flex;
  align-items: center;
`;

export const Chip = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 0.4ch;
  padding: 0.05rem 0.45rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: 999px;
  background: ${p => p.theme.colors.bg1};
  color: inherit;
  font: inherit;
  font-size: 0.8rem;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;

  &:is(span) {
    cursor: default;
  }

  &:hover:is(button),
  &:focus-visible {
    border-color: ${p => p.theme.colors.main};
  }

  svg {
    font-size: 0.75em;
  }
`;

export const Remove = styled.button`
  display: inline-flex;
  align-items: center;
  padding: 0.2rem;
  font-size: 0.7rem;
  border: none;
  background: none;
  color: ${p => p.theme.colors.textLight};
  cursor: pointer;

  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.text};
  }
`;

const DateInput = styled.input`
  font: inherit;
  font-size: 0.8rem;
  padding: 0 0.3rem;
  border: 1px solid ${p => p.theme.colors.main};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
`;
