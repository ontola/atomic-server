import { useEffect, useId, useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { Button } from '@tomic/ui/components/Button';
import { SimpleErrorBlock } from '@tomic/resource-ui/components/ErrorLook';
import type { TableQuestion } from './tableQuestions';

interface TableAccessDialogProps {
  /** The app's name, as the person knows it. */
  app: string;
  question: TableQuestion;
}

/**
 * An app wants to change rows in a table of the person.
 *
 * Drawn by this page rather than the app's frame, so only a click the person
 * makes here gives the right. Someone who cannot give it hears why instead.
 */
export function TableAccessDialog({
  app,
  question: { title, place, kind, reads, allow, answer },
}: TableAccessDialogProps): React.JSX.Element {
  const titleId = useId();
  const allowed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [dialogProps, show, close] = useDialog({
    onSuccess: () => answer(allowed.current),
    onCancel: () => answer(allowed.current),
  });

  useEffect(() => {
    show();
  }, [show]);

  const yes = () => {
    setBusy(true);
    setFailure(undefined);
    allow()
      .then(() => {
        allowed.current = true;
        close(true);
      })
      .catch((e: Error) => {
        setBusy(false);
        setFailure(e.message);
      });
  };

  if (kind !== 'ask') {
    return (
      <Dialog {...dialogProps} labelledBy={titleId} width='32rem'>
        <DialogTitle>
          <h1 id={titleId}>
            {app} can&apos;t change {title}
          </h1>
        </DialogTitle>
        <DialogContent>
          {kind === 'no-rights' ? (
            <Text>
              {app} wants to change rows in {title} ({place}), but you
              can&apos;t edit that table yourself. Ask someone who can to give
              you access.
            </Text>
          ) : (
            <Text>
              {app} wants to change rows in {title} ({place}). Someone else made
              this app, so only they can let it. Ask them to open the app and do
              this once.
            </Text>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => close(false)}>OK</Button>
        </DialogActions>
      </Dialog>
    );
  }

  return (
    <Dialog {...dialogProps} labelledBy={titleId} width='32rem'>
      <DialogTitle>
        <h1 id={titleId}>
          {reads ? (
            <>
              Let {app} read and change {title}?
            </>
          ) : (
            <>
              Let {app} change {title}?
            </>
          )}
        </h1>
      </DialogTitle>
      <DialogContent>
        {reads ? (
          <Text>
            {app} can then read everything in {title} ({place}), and also add,
            change and delete rows in it.
          </Text>
        ) : (
          <Text>
            {app} can then add, change and delete rows in {title} ({place}).
          </Text>
        )}
        <Hint>
          It can&apos;t change the columns of the table or who has access. You
          can take this back in the menu of the app, under “What it can read and
          change”.
        </Hint>
        {failure && <SimpleErrorBlock>{failure}</SimpleErrorBlock>}
      </DialogContent>
      <DialogActions>
        <Button subtle onClick={() => close(false)} disabled={busy}>
          Don&apos;t allow
        </Button>
        <Button onClick={yes} loading={busy ? 'Allow' : undefined}>
          Allow
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const Text = styled.p`
  margin: 0 0 ${p => p.theme.size(2)};
  overflow-wrap: anywhere;
`;

const Hint = styled(Text)`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.9rem;
`;
