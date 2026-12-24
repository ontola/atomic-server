import { useState, type JSX } from 'react';
import { Datatype, useEffectiveConstraint, useNumber } from '@tomic/react';
import { InputProps } from './ResourceField.js';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { useValidatedInput } from './formValidation/useValidatedInput.js';
import { ErrorChipInput } from './ErrorChip.js';
import { styled } from 'styled-components';
import { rangeProblem } from '../../helpers/withConstraint.js';

export default function InputNumber({
  resource,
  property,
  commit,
  commitDebounceInterval,
  required,
  ...props
}: InputProps): JSX.Element {
  const [value, setValue] = useNumber(resource, property.subject, {
    validate: false,
    commit,
    commitDebounce: commitDebounceInterval,
  });

  const constraint = useEffectiveConstraint(
    resource.getClasses(),
    property.subject,
  );
  const { error, setTouched, update } = useValidatedInput(value, setValue, {
    datatype: property.datatype,
    required,
    check: next => rangeProblem(constraint, next),
  });
  // Typed text that was not stored, kept so it can be corrected, or finished:
  // the 1 of 15 when the minimum is 10.
  const [rejected, setRejected] = useState<string>();

  function handleUpdate(e: React.ChangeEvent<HTMLInputElement>) {
    const text = e.target.value;
    setRejected(update(text === '' ? undefined : +text) ? undefined : text);
  }

  return (
    <Wrapper>
      <InputWrapper $invalid={!!error}>
        <InputStyled
          placeholder='Enter a number...'
          type='number'
          value={
            rejected ??
            (value === undefined || Number.isNaN(value) ? '' : value)
          }
          min={constraint.minimum}
          max={constraint.maximum}
          step={property.datatype === Datatype.INTEGER ? 1 : 'any'}
          onChange={handleUpdate}
          onBlur={setTouched}
          required={required}
          {...props}
        />
      </InputWrapper>
      {error && <ErrorChipInput top='2rem'>{error}</ErrorChipInput>}
    </Wrapper>
  );
}

const Wrapper = styled.div`
  flex: 1;
  width: fit-content;
  position: relative;
`;
