import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import { core, sameAgent, taskSchema, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { SearchBox } from '@tomic/resource-ui/components/forms/SearchBox/index';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { assignEntry } from '../../helpers/tasks/commentTask';
import { reassignTask } from '../../helpers/tasks/reassignTask';
import { rememberAssignee } from '../../helpers/tasks/recentPeople';
import { ReassignPeople } from './ReassignPeople';
import { subscribeAssignDialog, type AssignRequest } from './assignDialogState';

/**
 * Shared picker for adding someone and for transferring your own assignment.
 * The picker is the Assignees field's own (you, then the people of the
 * resource's drive, which need not be the open one);
 * picking someone adds them to `task/v1/assignees` on that resource, whatever
 * its class. A comment's entry id gets its task resource (`assignEntry`), a
 * document's checklist item its own (`assignDocItem`, as `assign`).
 */
export function AssignDialogHost(): JSX.Element | null {
  const [open, setOpen] = useState<AssignRequest>();
  const [request, setRequest] = useState(0);

  useEffect(
    () =>
      subscribeAssignDialog(selection => {
        setOpen(selection);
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
  replace,
  drive: taskDrive,
  onClosed,
}: AssignRequest & {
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
  const drive = useDriveOf(subject, taskDrive);

  useEffect(() => {
    show();
  }, [show]);

  const assign = async (agent: string | undefined) => {
    if (!agent || (replace && sameAgent(replace, agent))) return;
    const me = store.getAgent()?.subject;

    close(true);

    try {
      if (replace) {
        const resource = await store.getResource(subject);

        if (
          !sameAgent(store.getAgent()?.subject ?? '', replace) ||
          !(await reassignTask(resource, replace, agent))
        ) {
          toast.error('This task is no longer assigned to you.');

          return;
        }
      } else if (assignWith) {
        await assignWith(agent);
      } else if (parseEntryId(subject)) {
        // A comment: its task resource holds the assignees.
        await assignEntry(store, subject, agent);
      } else {
        const resource = await store.getResource(subject);
        await assignAgent(resource, taskSchema.properties.assignees, agent);
      }

      if (me && drive) rememberAssignee(me, drive, agent);
      toast.success(replace ? 'Reassigned' : 'Assigned');
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <Dialog {...dialogProps}>
      <Dialog.Title>
        <h1>{replace ? 'Reassign' : 'Assign'}</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Padded>
          {replace && (
            <p>Choose someone to replace you. Other assignees stay assigned.</p>
          )}
          <SearchBox
            autoFocus={!replace}
            value={undefined}
            isA={core.classes.agent}
            drive={drive}
            excludeAgent={replace}
            placeholder='Search people'
            onChange={assign}
          />
          {replace && drive && (
            <ReassignPeople
              subject={subject}
              drive={drive}
              me={replace}
              onPick={assign}
            />
          )}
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
function useDriveOf(subject: string, knownDrive?: string): string | undefined {
  const store = useStore();
  const [drive, setDrive] = useState<string>();

  useEffect(() => {
    if (knownDrive) return;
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
  }, [store, subject, knownDrive]);

  return knownDrive ?? drive;
}

const Padded = styled.div`
  padding: 2px;
  min-width: min(24rem, 80vw);
`;
