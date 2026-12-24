import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import {
  sameAgent,
  taskSchema,
  useArray,
  useResource,
  useStore,
} from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { assignEntry } from '../../helpers/tasks/commentTask';
import { reassignTask } from '../../helpers/tasks/reassignTask';
import { rememberAssignee } from '../../helpers/tasks/recentPeople';
import { AssigneePicker } from './AssigneePicker';
import { InviteByEmail } from './InviteByEmail';
import { useInviteTarget, type SharedTarget } from './useInviteTarget';
import { subscribeAssignDialog, type AssignRequest } from './assignDialogState';

/**
 * Shared picker for adding someone and for transferring your own assignment.
 * Picking someone adds them to `task/v1/assignees` on that resource, whatever
 * its class. A comment's entry id gets its task resource (`assignEntry`), a
 * document's checklist item its own (`assignDocItem`, as `assign`).
 * A typed email address goes to a step that says what inviting them does.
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
  const part = !!assignWith || !!parseEntryId(subject);
  const invite = useInviteTarget({
    subject,
    part,
    drive: drive ?? undefined,
  });
  const [assigned] = useArray(
    useResource(part ? undefined : subject),
    taskSchema.properties.assignees,
  );
  const others = replace && assigned.some(s => !sameAgent(s, replace));
  const [email, setEmail] = useState('');
  // Typing the address or ID of someone who is not in the list.
  const [elsewhere, setElsewhere] = useState(false);
  // What the person was told is what gets shared, so keep it while they read.
  const [inviting, setInviting] = useState<SharedTarget>();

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

  if (inviting && drive)
    return (
      <Dialog {...dialogProps}>
        <InviteByEmail
          email={email}
          subject={subject}
          drive={drive}
          invite={inviting}
          replace={replace}
          onBack={() => setInviting(undefined)}
          onDone={() => close(true)}
        />
      </Dialog>
    );

  return (
    <Dialog {...dialogProps}>
      <Dialog.Title>
        <h1>{replace ? 'Reassign' : 'Assign'}</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Padded>
          {others && (
            <p>Choose someone to replace you. Other assignees stay assigned.</p>
          )}
          {drive === null ? (
            <p role='alert'>Could not load people for this drive.</p>
          ) : (
            <AssigneePicker
              subject={part ? undefined : subject}
              drive={drive}
              replace={replace}
              invite={invite}
              initialAddress={email}
              elsewhere={elsewhere}
              onElsewhere={() => setElsewhere(true)}
              onPick={assign}
              onInvite={(address, target) => {
                setEmail(address);
                setInviting(target);
              }}
            />
          )}
        </Padded>
      </Dialog.Content>
      <Dialog.Actions>
        {elsewhere ? (
          <Button subtle onClick={() => setElsewhere(false)}>
            Back
          </Button>
        ) : (
          <Button subtle onClick={() => close(false)}>
            Cancel
          </Button>
        )}
      </Dialog.Actions>
    </Dialog>
  );
}

/**
 * The drive `subject` lives in. Wait for its root before offering people
 * because a task may belong to a different drive than the open one.
 */
function useDriveOf(subject: string, knownDrive?: string) {
  const store = useStore();
  const [drive, setDrive] = useState<string | null>();

  useEffect(() => {
    if (knownDrive) return;
    let live = true;

    // A comment (`<page>#<key>`) is in its page's drive.
    store
      .getResource(parseEntryId(subject)?.page ?? subject)
      .then(resource => store.getResourceAncestry(resource))
      .then(ancestry => {
        if (live) setDrive(ancestry.at(-1) ?? null);
      })
      .catch(() => {
        if (live) setDrive(null);
      });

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
