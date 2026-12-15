import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import { core, taskSchema, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { SearchBox } from '@tomic/resource-ui/components/forms/SearchBox/index';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { assignEntry } from '../../helpers/tasks/commentTask';
import { subscribeAssignDialog, type AssignWith } from './assignDialogState';

/**
 * Shows the agent picker when something calls `openAssignDialog(subject)`.
 * The picker is the Assignees field's own (you, then the people of the
 * resource's drive, which need not be the open one);
 * picking someone adds them to `task/v1/assignees` on that resource, whatever
 * its class. A comment's entry id gets its task resource (`assignEntry`), a
 * document's checklist item its own (`assignDocItem`, as `assign`).
 */
export function AssignDialogHost(): JSX.Element | null {
  const [open, setOpen] = useState<{ subject: string; assign?: AssignWith }>();
  const [request, setRequest] = useState(0);

  useEffect(
    () =>
      subscribeAssignDialog((subject, assign) => {
        setOpen({ subject, assign });
        setRequest(r => r + 1);
      }),
    [],
  );

  if (!open) return null;

  return (
    <AssignDialog key={request} {...open} onClosed={() => setOpen(undefined)} />
  );
}

function AssignDialog({
  subject,
  assign: assignWith,
  onClosed,
}: {
  subject: string;
  assign?: AssignWith;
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
  const drive = useDriveOf(subject);

  useEffect(() => {
    show();
  }, [show]);

  const assign = async (agent: string | undefined) => {
    if (!agent) return;

    close(true);

    try {
      if (assignWith) {
        await assignWith(agent);
      } else if (parseEntryId(subject)) {
        // A comment: its task resource holds the assignees.
        await assignEntry(store, subject, agent);
      } else {
        const resource = await store.getResource(subject);
        await assignAgent(resource, taskSchema.properties.assignees, agent);
      }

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
            drive={drive}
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

/**
 * The drive `subject` lives in: the root of its parent chain. Undefined until
 * known (the picker then searches the open drive).
 */
function useDriveOf(subject: string): string | undefined {
  const store = useStore();
  const [drive, setDrive] = useState<string>();

  useEffect(() => {
    let live = true;

    // A comment (`<page>#<key>`) is in its page's drive.
    store
      .getResource(parseEntryId(subject)?.page ?? subject)
      .then(resource => store.getResourceAncestry(resource))
      .then(ancestry => {
        if (live) setDrive(ancestry.at(-1));
      })
      .catch(() => undefined);

    return () => {
      live = false;
    };
  }, [store, subject]);

  return drive;
}

const Padded = styled.div`
  padding: 2px;
  min-width: min(24rem, 80vw);
`;
