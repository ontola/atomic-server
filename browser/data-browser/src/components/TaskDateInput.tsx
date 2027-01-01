import { useEffect, useRef } from 'react';
import { styled } from 'styled-components';

/** WebKit reports a half-typed year ("20") as a valid date in the year 0020. */
const FIRST_YEAR = 1900;

function complete(date: string): boolean {
  return parseInt(date, 10) >= FIRST_YEAR;
}

interface Props {
  compact?: boolean;
  min?: string;
  value?: string;
  onChange: (date: string) => void;
  onClose: () => void;
}

export function TaskDateInput({
  compact,
  min,
  value,
  onChange,
  onClose,
}: Props) {
  const input = useRef<HTMLInputElement>(null);
  // Someone else can change the date while the input is open.
  const start = useRef(value);
  const typing = useRef(false);
  const finished = useRef(false);
  const pending = useRef<number | undefined>(undefined);

  useEffect(() => {
    input.current?.focus();

    try {
      input.current?.showPicker?.();
    } catch {
      // The visible date input also works without a system picker.
    }

    return () => window.clearTimeout(pending.current);
  }, []);

  function finish(save: boolean, enter = false) {
    const field = input.current;
    if (!field || finished.current) return;
    const date = field.value;
    const valid = !!date && field.validity.valid;

    // Enter on a year still being typed keeps the field open; leaving the
    // field keeps the old date.
    if (enter && valid && !complete(date)) return;
    finished.current = true;

    if (save && valid && complete(date) && date !== start.current) {
      onChange(date);
    }

    onClose();
  }

  return (
    <DateInput
      ref={input}
      $compact={compact}
      type='date'
      min={min}
      aria-label={min ? 'First due date' : 'Due date'}
      data-testid='due-date-input'
      defaultValue={value}
      onBlur={() => finish(true)}
      onKeyDown={event => {
        window.clearTimeout(pending.current);
        // Space opens WebKit's calendar, which then receives the keyup.
        typing.current = event.key !== ' ';

        if (event.key === 'Escape' || event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === 'Enter', event.key === 'Enter');
        }
      }}
      onKeyUp={() => {
        typing.current = false;
      }}
      onChange={event => {
        // WebKit still accesses the native date control after dispatching
        // input. Unmounting it here can crash the entire WebContent process.
        // A single keystroke can also produce a valid but unfinished date.
        window.clearTimeout(pending.current);
        if (
          typing.current ||
          !event.currentTarget.value ||
          !event.currentTarget.validity.valid ||
          !complete(event.currentTarget.value)
        )
          return;
        pending.current = window.setTimeout(() => finish(true), 0);
      }}
    />
  );
}

const DateInput = styled.input<{ $compact?: boolean }>`
  font: inherit;
  font-size: ${p => (p.$compact ? '0.8rem' : '0.85rem')};
  padding: ${p => (p.$compact ? '0 0.3rem' : '0.35rem')};
  border-radius: ${p => p.theme.radius};
  border: 1px solid
    ${p => (p.$compact ? p.theme.colors.main : p.theme.colors.bg2)};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
`;
