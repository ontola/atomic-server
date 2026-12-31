import { useArray, useEffectiveConstraint } from '@tomic/react';
import type { JSX } from 'react';
import { styled } from 'styled-components';
import { ErrMessage } from '@tomic/ui/components/forms/InputStyles';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { useTagData } from '../Tag/useTagData.js';
import { useValidation } from './formValidation/useValidation.js';
import type { InputProps } from './ResourceField.js';

/** The options of a select column, all in sight: a list for one choice, and
 *  checkboxes for more. */
export function InputOptions({
  resource,
  property,
  required,
  disabled,
  commit,
  commitDebounceInterval,
  id,
  labelId,
}: InputProps): JSX.Element {
  const [chosen, setChosen] = useArray(resource, property.subject, {
    commit,
    commitDebounce: commitDebounceInterval,
  });
  const { maxItems } = useEffectiveConstraint(
    resource.getClasses(),
    property.subject,
  );
  const missing = required && chosen.length === 0 ? 'Required' : undefined;
  const { error, setError, setTouched } = useValidation(missing);
  // Also what is chosen and not among them, to see it and take it away.
  const options = [...new Set([...(property.allowsOnly ?? []), ...chosen])];

  const choose = (next: string[]) => {
    setChosen(next.length > 0 ? next : undefined);
    setError(required && next.length === 0 ? 'Required' : undefined);
  };

  return (
    <>
      {maxItems === 1 ? (
        <BasicSelect
          id={id}
          aria-labelledby={labelId}
          disabled={disabled}
          value={chosen[0] ?? ''}
          onBlur={setTouched}
          onChange={e => choose(e.target.value ? [e.target.value] : [])}
        >
          <option value='' />
          {options.map(option => (
            <Option key={option} subject={option} />
          ))}
        </BasicSelect>
      ) : (
        <Choices>
          {options.map(option => (
            <Choice
              key={option}
              subject={option}
              disabled={disabled}
              checked={chosen.includes(option)}
              onChange={on =>
                choose(
                  // In the order of the column, whatever is ticked first.
                  options.filter(each =>
                    each === option ? on : chosen.includes(each),
                  ),
                )
              }
            />
          ))}
        </Choices>
      )}
      {error && <ErrMessage>{error}</ErrMessage>}
    </>
  );
}

function Option({ subject }: { subject: string }): JSX.Element {
  const { text } = useTagData(subject);

  return <option value={subject}>{text}</option>;
}

function Choice({
  subject,
  ...props
}: {
  subject: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}): JSX.Element {
  const { text } = useTagData(subject);

  return (
    <CheckboxLabel>
      <Checkbox {...props} />
      {text}
    </CheckboxLabel>
  );
}

const Choices = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1.25rem;
`;
