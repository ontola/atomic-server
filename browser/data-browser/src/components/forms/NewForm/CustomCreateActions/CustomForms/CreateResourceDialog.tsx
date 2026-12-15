import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '../../../../Dialog';
import Field from '../../../Field';
import {
  InlineErrMessage,
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';

/** Whether the dialog is saving, so its fields stay as submitted. */
const CreatingContext = createContext(false);

interface CreateResourceDialogProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
  onCreate: () => Promise<unknown>;
  disabled: boolean;
  submitLabel?: string;
  submitTestId?: string;
}

/**
 * Give Enter and the footer button the same form and validation. The dialog
 * stays open while `onCreate` runs and shows its error inline when it throws,
 * so the person can correct the form and try again.
 */
export function CreateResourceDialog({
  title,
  children,
  onClose,
  onCreate,
  disabled,
  submitLabel,
  submitTestId,
}: CreateResourceDialogProps) {
  const formId = useId();
  const titleId = useId();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const [dialogProps, show, hide] = useDialog({
    onCancel: onClose,
    onSuccess: onClose,
  });

  useEffect(show, [show]);

  const submit = () => {
    if (disabled || pending.current) return;

    pending.current = true;
    setCreating(true);
    setError(undefined);
    onCreate().then(
      () => hide(true),
      reason => {
        pending.current = false;
        setCreating(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
  };

  return (
    <Dialog
      {...dialogProps}
      labelledBy={titleId}
      disableLightDismiss={creating}
    >
      <DialogTitle>
        <h1 id={titleId}>{title}</h1>
      </DialogTitle>
      <DialogContent>
        <form
          id={formId}
          onSubmit={event => {
            event.preventDefault();
            submit();
          }}
        >
          <CreatingContext.Provider value={creating}>
            {children}
          </CreatingContext.Provider>
          {error && <InlineErrMessage role='alert'>{error}</InlineErrMessage>}
        </form>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => hide(false)} disabled={creating} subtle>
          Cancel
        </Button>
        <Button
          type='submit'
          form={formId}
          disabled={disabled || creating}
          loading={creating ? 'Creating' : undefined}
          data-testid={submitTestId}
        >
          {submitLabel ?? 'Create'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function NameField({
  label,
  value,
  onChange,
  placeholder,
  testId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testId?: string;
}) {
  const id = useId();
  const creating = useContext(CreatingContext);

  return (
    <Field required label={label} fieldId={id}>
      <InputWrapper>
        <InputStyled
          id={id}
          autoFocus
          disabled={creating}
          data-testid={testId}
          placeholder={placeholder}
          value={value}
          onChange={event => onChange(event.target.value)}
        />
      </InputWrapper>
    </Field>
  );
}

export const Explanation = styled.p`
  color: ${p => p.theme.colors.textLight};
  max-width: 60ch;
`;
