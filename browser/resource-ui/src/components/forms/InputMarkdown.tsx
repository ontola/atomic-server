import type { JSX } from 'react';
import { useString } from '@tomic/react';
import { InputProps } from './ResourceField.js';
import { ErrMessage } from '@tomic/ui/components/forms/InputStyles';
import { MarkdownInput } from './MarkdownInput.js';
import { useValidatedInput } from './formValidation/useValidatedInput.js';

export default function InputMarkdown({
  resource,
  property,
  commit,
  commitDebounceInterval,
  required,
  autoFocus,
  id,
  labelId,
}: InputProps): JSX.Element {
  const [value, setValue] = useString(resource, property.subject, {
    validate: false,
    commit,
    commitDebounce: commitDebounceInterval,
  });

  const { error, setTouched, update } = useValidatedInput(value, setValue, {
    datatype: property.datatype,
    required,
  });

  // The editor is uncontrolled: `initialContent` seeds it once and it reports
  // changes back through `onChange`, so `update` never has to write back into
  // the editor.
  return (
    <>
      <MarkdownInput
        key={`${resource.subject}-${property.subject}`}
        initialContent={value}
        autoFocus={autoFocus}
        id={id}
        labelId={labelId}
        onChange={update}
        onBlur={setTouched}
      />
      {error && <ErrMessage>{error}</ErrMessage>}
    </>
  );
}
