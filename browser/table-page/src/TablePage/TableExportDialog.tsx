import { useEffect, useState } from 'react';
import { useStore, type Store } from '@tomic/react';
import { FaDownload } from 'react-icons/fa6';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { ButtonLink } from '@tomic/resource-ui/components/ButtonLink';
import { Button } from '@tomic/ui/components/Button';
import { ErrorLook } from '@tomic/resource-ui/components/ErrorLook';

interface TableExportDialogProps {
  subject: string;
  show: boolean;
  bindShow: React.Dispatch<boolean>;
}

const buildLink = (subject: string, refAsSubject: boolean, store: Store) => {
  const url = new URL(`${store.getServerUrl()}/export`);

  url.searchParams.set('format', 'csv');
  url.searchParams.set('subject', subject);
  url.searchParams.set('display_refs_as_name', refAsSubject ? 'false' : 'true');

  return url.toString();
};

/** Saves a CSV the local database made as a file (a drive no server hosts). */
const downloadLocalCsv = async (
  subject: string,
  refAsSubject: boolean,
  store: Store,
) => {
  const { filename, csv } = await store.exportCsv(subject, {
    displayRefsAsName: !refAsSubject,
  });
  const url = URL.createObjectURL(
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

export function TableExportDialog({
  subject,
  show,
  bindShow,
}: TableExportDialogProps): React.JSX.Element {
  const store = useStore();
  const [dialogProps, showDialog] = useDialog({ bindShow });
  const [refAsSubject, setRefAsSubject] = useState(false);
  const [error, setError] = useState<string>();

  const local = store.exportsCsvLocally(subject);

  useEffect(() => {
    if (show) {
      showDialog();
    }
  }, [show, showDialog]);

  return (
    <>
      <Dialog {...dialogProps}>
        <DialogTitle>
          <h1>Export table as CSV</h1>
        </DialogTitle>
        <DialogContent>
          <CheckboxLabel>
            <Checkbox checked={refAsSubject} onChange={setRefAsSubject} />{' '}
            <span>Reference resources by subject instead of name.</span>
          </CheckboxLabel>
          {error && <ErrorLook>{error}</ErrorLook>}
        </DialogContent>
        <DialogActions>
          {local ? (
            <Button
              onClick={() => {
                setError(undefined);
                downloadLocalCsv(subject, refAsSubject, store).catch(e =>
                  setError(e instanceof Error ? e.message : String(e)),
                );
              }}
            >
              <FaDownload />
              <span>Download</span>
            </Button>
          ) : (
            <ButtonLink download href={buildLink(subject, refAsSubject, store)}>
              <FaDownload />
              <span>Download</span>
            </ButtonLink>
          )}
        </DialogActions>
      </Dialog>
    </>
  );
}
