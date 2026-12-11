import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import { core, taskSchema, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { SearchBox } from '@tomic/resource-ui/components/forms/SearchBox/index';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { subscribeAssignDialog } from './assignDialogState';

/**
 * Shows the agent picker when something calls `openAssignDialog(subject)`.
 * The picker is the Assignees field's own (you, then the drive's people);
 * picking someone adds them to `task/v1/assignees` on that resource, whatever
 * its class.
 */
export function AssignDialogHost(): JSX.Element | null {
  const [subject, setSubject] = useState<string>();
  const [request, setRequest] = useState(0);

  useEffect(
    () =>
      subscribeAssignDialog(next => {
        setSubject(next);
        setRequest(r => r + 1);
      }),
    [],
  );

  if (!subject) return null;

  return (
    <AssignDialog
      key={request}
      subject={subject}
      onClosed={() => setSubject(undefined)}
    />
  );
}

function AssignDialog({
  subject,
  onClosed,
}: {
  subject: string;
  onClosed: () => void;
}): JSX.Element {
  const store = useStore();
  // Stable, so `show` keeps its identity and the dialog opens once.
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  });
  const bindShow = useCallback((open: boolean) => {
    if (!open) onClosedRef.current();
  }, []);
  const [dialogProps, show, close] = useDialog({ bindShow });

  useEffect(() => {
    show();
  }, [show]);

  const assign = async (agent: string | undefined) => {
    if (!agent) return;

    close(true);

    try {
      const resource = await store.getResource(subject);
      await assignAgent(resource, taskSchema.properties.assignees, agent);
      toast.success('Assigned');
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <Dialog {...dialogProps}>
      <Dialog.Title>
        <h1>Assign</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Padded>
          <SearchBox
            autoFocus
            value={undefined}
            isA={core.classes.agent}
            placeholder='Search people'
            onChange={assign}
          />
        </Padded>
      </Dialog.Content>
      <Dialog.Actions>
        <Button subtle onClick={() => close(false)}>
          Cancel
        </Button>
      </Dialog.Actions>
    </Dialog>
  );
}

const Padded = styled.div`
  padding: 2px;
  min-width: min(24rem, 80vw);
`;
