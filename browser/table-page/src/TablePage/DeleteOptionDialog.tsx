import { useStore } from '@tomic/react';
import { useEffect, useState, type JSX } from 'react';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { useTagData } from '@tomic/resource-ui/components/Tag/useTagData';
import { plural } from '@tomic/resource-ui/helpers/plural';
import {
  deleteColumnOption,
  rowsWithOption,
  type OptionTarget,
} from './columnOptions.js';

interface DeleteOptionDialogProps {
  target: OptionTarget;
  /** The option is a column of the board the user is looking at. */
  onBoard?: boolean;
  onClose: () => void;
}

/** Asks before an option of a select column goes, and says what that does. */
export function DeleteOptionDialog({
  target,
  onBoard = false,
  onClose,
}: DeleteOptionDialogProps): JSX.Element {
  const store = useStore();
  const { text } = useTagData(target.option);
  const [rows, setRows] = useState<number>();

  useEffect(() => {
    let active = true;

    rowsWithOption(store, target).then(
      found => active && setRows(found.length),
      error => {
        if (!active) return;
        store.notifyError(error as Error);
        onClose();
      },
    );

    return () => {
      active = false;
    };
    // What the dialog was opened for; a sync halfway should not restart it.
  }, [store, target.option, target.property]);

  return (
    <ConfirmationDialog
      title={onBoard ? 'Delete column' : 'Delete option'}
      confirmLabel='Delete'
      theme={ConfirmationDialogTheme.Alert}
      confirmDisabled={rows === undefined}
      show
      bindShow={show => {
        if (!show) onClose();
      }}
      onConfirm={() => {
        deleteColumnOption(store, target).catch(error =>
          store.notifyError(error as Error),
        );
      }}
    >
      <p>
        Are you sure you want to delete <strong>{text}</strong>?
      </p>
      {rows !== undefined && rows > 0 && onBoard && (
        <p>
          {plural(rows, [
            'It has # card. That card is kept and moves to “No status”.',
            'It has # cards. They are kept and move to “No status”.',
          ])}
        </p>
      )}
      {rows !== undefined && rows > 0 && !onBoard && (
        <p>
          {plural(rows, [
            '# row has it. That row is kept, without this option.',
            '# rows have it. They are kept, without this option.',
          ])}
        </p>
      )}
      {rows === 0 && onBoard && <p>It has no cards.</p>}
    </ConfirmationDialog>
  );
}
