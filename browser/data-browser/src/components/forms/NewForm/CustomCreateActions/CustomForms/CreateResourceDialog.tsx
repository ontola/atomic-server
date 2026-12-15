import { useEffect, useId, type ReactNode } from 'react';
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
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';

interface CreateResourceDialogProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
  onCreate: () => Promise<unknown>;
  disabled: boolean;
  submitLabel?: string;
  submitTestId?: string;
}

/** Give Enter and the footer button the same form and validation. */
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
  const [dialogProps, show, hide] = useDialog({
    onCancel: onClose,
    onSuccess: async () => {
      await onCreate();
      onClose();
    },
  });

  useEffect(show, [show]);

  return (
    <Dialog {...dialogProps} labelledBy={titleId}>
      <DialogTitle>
        <h1 id={titleId}>{title}</h1>
      </DialogTitle>
      <DialogContent>
        <form
          id={formId}
          onSubmit={event => {
            event.preventDefault();
            if (!disabled) hide(true);
          }}
        >
          {children}
        </form>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => hide(false)} subtle>
          Cancel
        </Button>
        <Button
          type='submit'
          form={formId}
          disabled={disabled}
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

  return (
    <Field required label={label} fieldId={id}>
      <InputWrapper>
        <InputStyled
          id={id}
          autoFocus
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
