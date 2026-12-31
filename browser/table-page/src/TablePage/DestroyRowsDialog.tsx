import type { Resource } from '@tomic/react';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';

interface DestroyRowsDialogProps {
  rows: Resource[];
  /** Called for each row that is gone. */
  onDestroyed: () => void;
  onClose: () => void;
}

/** Asks before destroying rows, with what is below them, for good. */
export function DestroyRowsDialog({
  rows,
  onDestroyed,
  onClose,
}: DestroyRowsDialogProps) {
  const { reportError } = useResourceUIHost();

  const destroyRows = async () => {
    for (const row of rows) {
      await row.destroy();
      onDestroyed();
    }
  };

  return (
    <ConfirmationDialog
      show
      title='Delete permanently'
      theme={ConfirmationDialogTheme.Alert}
      confirmLabel='Delete permanently'
      bindShow={show => !show && onClose()}
      onConfirm={() => void destroyRows().catch(reportError)}
    >
      <p>
        You have no access to the Trash of this drive. These rows and everything
        below them, such as subtasks, will be deleted permanently:
      </p>
      <ul>
        {rows.map(row => (
          <li key={row.subject}>{row.title}</li>
        ))}
      </ul>
    </ConfirmationDialog>
  );
}
