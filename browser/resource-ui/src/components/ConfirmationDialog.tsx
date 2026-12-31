import { useEffect, type JSX } from 'react';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from './Dialog/index.js';
import { Button } from '@tomic/ui/components/Button';

export enum ConfirmationDialogTheme {
  Default = 'default',
  Alert = 'alert',
}

interface ConfirmationDialogProps {
  title: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm?: () => void;
  confirmDisabled?: boolean;
  onCancel?: () => void;
  theme?: ConfirmationDialogTheme;
  show: boolean;
  bindShow?: (show: boolean) => void;
}

export function ConfirmationDialog({
  title,
  confirmLabel = 'Confirm',
  cancelLabel,
  onConfirm,
  confirmDisabled,
  onCancel,
  children,
  show,
  bindShow,
  theme = ConfirmationDialogTheme.Default,
}: React.PropsWithChildren<ConfirmationDialogProps>): JSX.Element {
  const [dialogProps, showDialog, hideDialog] = useDialog({
    bindShow,
    onCancel,
    onSuccess: onConfirm,
  });

  useEffect(() => {
    if (show) {
      showDialog();
    }
  }, [show]);

  if (!show) {
    return <></>;
  }

  return (
    <Dialog {...dialogProps}>
      <DialogTitle>
        <h1>{title}</h1>
      </DialogTitle>
      <DialogContent>{children}</DialogContent>
      <DialogActions>
        <Button
          onClick={() => hideDialog(false)}
          subtle
          // A long confirm label must not squeeze it.
          style={{ flexShrink: 0 }}
        >
          {cancelLabel ?? 'Cancel'}
        </Button>
        <Button
          onClick={() => hideDialog(true)}
          disabled={confirmDisabled}
          alert={theme === ConfirmationDialogTheme.Alert}
        >
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
