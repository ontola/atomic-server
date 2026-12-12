import { useId, useState, type KeyboardEvent } from 'react';
import { Button } from '@tomic/ui/components/Button';
import {
  Input,
  InlineErrMessage,
} from '@tomic/ui/components/forms/InputStyles';
import { Column, Row } from '@tomic/ui/components/Row';
import { resourceAddress } from '../../helpers/resourceAddress';
import { sameDrive } from '../../helpers/driveSubjects';

type Props = {
  onOpen: (subject: string) => void;
} & (
  | { kind: 'drive'; current?: string; onDismiss: () => void }
  | { kind: 'resource'; initial?: string }
);

export function OpenAddressForm(props: Props) {
  const id = useId();
  const isDrive = props.kind === 'drive';
  const [value, setValue] = useState(isDrive ? '' : (props.initial ?? ''));
  const subject = resourceAddress(value, props.kind);
  const invalid = !!value.trim() && !subject;
  const current = isDrive && !!subject && sameDrive(subject, props.current);

  function dismiss(event: KeyboardEvent) {
    if (isDrive && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      props.onDismiss();
    }
  }

  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        if (subject && !current) props.onOpen(subject);
      }}
    >
      <Column gap='0.5rem'>
        <label htmlFor={id}>
          {isDrive ? 'Open a drive by URL or DID' : 'Resource URL or ID'}
        </label>
        <Row wrapItems gap='0.5rem'>
          <Input
            id={id}
            autoFocus={isDrive}
            data-testid={isDrive ? 'drive-url-input' : undefined}
            value={value}
            aria-invalid={invalid}
            aria-describedby={invalid || current ? id + '-hint' : undefined}
            $invalid={invalid}
            autoComplete='off'
            spellCheck={false}
            required
            onKeyDown={dismiss}
            onChange={event => setValue(event.target.value)}
          />
          <Button
            type='submit'
            onKeyDown={dismiss}
            data-test={isDrive ? 'drive-url-save' : undefined}
            disabled={!subject || current}
          >
            Open
          </Button>
        </Row>
        {invalid && (
          <InlineErrMessage id={id + '-hint'} role='status'>
            Enter a valid URL or Atomic ID.
          </InlineErrMessage>
        )}
        {current && (
          <small id={id + '-hint'} role='status'>
            This drive is already open.
          </small>
        )}
      </Column>
    </form>
  );
}
