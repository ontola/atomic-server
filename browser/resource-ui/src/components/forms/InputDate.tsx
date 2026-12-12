import { useValue } from '@tomic/react';
import { DatePicker } from '@tomic/ui/components/forms/DatePicker';
import {
  formatDateInput,
  formatDateTimeInput,
  parseDateInput,
  parseDateTimeInput,
} from '@tomic/ui/helpers/dates/dateInput';
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { styled } from 'styled-components';
import { ErrorChipInput } from './ErrorChip.js';
import { useValidatedInput } from './formValidation/useValidatedInput.js';
import { checkForInitialRequiredValue } from './formValidation/useValidation.js';
import type { InputProps } from './ResourceField.js';

export function InputDate({
  resource,
  property,
  commit,
  commitDebounceInterval,
  required,
  labelId,
  withTime = false,
  ...props
}: InputProps & { withTime?: boolean }): React.JSX.Element {
  const [value, setValue] = useValue(resource, property.subject, {
    commit,
    commitDebounce: commitDebounceInterval,
    validate: false,
  });

  const { error, setError, setTouched, update } = useValidatedInput(
    value,
    setValue,
    { datatype: property.datatype, required },
  );

  const errorId = useId();
  const format = withTime ? formatDateTimeInput : formatDateInput;
  const parse = withTime ? parseDateTimeInput : parseDateInput;
  const [draft, setDraft] = useState<{ source: typeof value; text: string }>();

  // A remote edit supersedes any draft based on the previous value.
  if (draft && draft.source !== value) {
    setDraft(undefined);
  }

  const entered = draft?.text.trim();
  const validation =
    entered && parse(entered) === undefined
      ? withTime
        ? 'Enter a valid date and time'
        : 'Enter a valid date'
      : checkForInitialRequiredValue(entered ?? value, required);

  // Keep Save in sync while typing, without writing intermediate dates.
  useEffect(() => {
    setError(validation);
  }, [validation, setError]);

  function commitText(nextText: string | undefined) {
    setTouched();

    if (nextText === undefined) return;

    const next = parse(nextText);

    if (next === undefined && nextText.trim()) return;

    // Unchanged minute-precision text must not erase seconds or milliseconds.
    if (format(next) === format(value) || update(next)) {
      setDraft(undefined);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;

    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitText(entered);
    } else if (event.key === 'Escape' && draft !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      setDraft(undefined);
    }
  }

  return (
    <Wrapper>
      <DatePicker
        {...props}
        withTime={withTime}
        value={draft?.text ?? format(value)}
        required={required}
        invalid={!!error}
        aria-labelledby={labelId}
        aria-describedby={error ? errorId : undefined}
        onTextChange={next => setDraft({ source: value, text: next })}
        onPick={commitText}
        onKeyDown={handleKeyDown}
        onBlur={() => commitText(entered)}
      />
      {error && (
        <ErrorChipInput id={errorId} role='alert'>
          {error}
        </ErrorChipInput>
      )}
    </Wrapper>
  );
}

const Wrapper = styled.div`
  position: relative;
  min-width: 0;
`;
