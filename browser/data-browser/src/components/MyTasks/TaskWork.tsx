import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { LuLink2 } from 'react-icons/lu';
import { styled } from 'styled-components';
import {
  core,
  isAtomicIdentifier,
  isTaskActivityKey,
  randomTaskActivityKey,
  taskSchema,
  type TaskActivityEntry,
} from '@tomic/lib';
import {
  type Resource,
  useStore,
  useResource,
  useString,
  useCurrentAgent,
} from '@tomic/react';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { toShortRelativeTime } from '@tomic/resource-ui/helpers/dates/relativeDate';
import {
  ResourceRow,
  ResourceRowDescription,
} from '@tomic/resource-ui/views/ResourceRow';
import { Button } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { useSettings } from '../../helpers/AppSettings';
import { Dialog, useDialog, type InternalDialogProps } from '../Dialog';
import {
  ToastBody,
  ToastCard,
  ToastText,
  ToastTitle,
} from '../Notifications/toastStyles';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';
import { ONBOARDING_BOARD_ID } from '../../helpers/tasks/onboardingBoard';
import { useTaskLink } from './useTaskLink';

const Hint = styled.small`
  color: ${p => p.theme.colors.textLight};
`;

const Notice = styled(ToastCard)<{ $navbarTop: boolean }>`
  position: fixed;
  z-index: ${p => p.theme.zIndex.networkIndicator};
  bottom: ${p =>
    p.$navbarTop ? '1rem' : `calc(${p.theme.heights.breadCrumbBar} + 1rem)`};
  left: 50%;
  transform: translateX(-50%);
  cursor: default;
  width: max-content;
  max-width: min(28rem, 100vw - 2rem);
  & > :is(svg, button) {
    flex-shrink: 0;
  }
`;

export function WorkingTaskNotice(): React.JSX.Element | null {
  const store = useStore();
  const task = useSyncExternalStore(
    store.subscribeWorkingTask,
    store.getWorkingTask,
  );

  return task ? <LinkingNotice task={task} /> : null;
}

function LinkingNotice({ task }: { task: string }) {
  const store = useStore();
  const { navbarTop } = useSettings();
  const { title } = useTaskLink(useResource(task));

  return (
    <Notice as='aside' $navbarTop={navbarTop} aria-label='Task work context'>
      <LuLink2 aria-hidden />
      <ToastBody role='status'>
        <ToastText>Linking edits to</ToastText>
        <ToastTitle title={title}>{title}</ToastTitle>
      </ToastBody>
      <Button ghost onClick={() => store.stopTaskWork()}>
        Stop linking
      </Button>
    </Notice>
  );
}

type TaskWorkProps = {
  resource: Resource;
  title: string;
  drive: string;
  canWrite: boolean;
};

export function TaskWorkActions(
  props: TaskWorkProps,
): React.JSX.Element | null {
  const { resource, title, canWrite } = props;
  const store = useStore();
  const [agent] = useCurrentAgent();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [dialogProps, show, , visible] = useDialog({ triggerRef });
  const [key] = useString(resource, taskSchema.properties.activityKey);
  const [localId] = useString(resource, core.properties.localId);
  const hasKey = isTaskActivityKey(key);
  if (
    !agent ||
    (!hasKey && localId?.startsWith(`${ONBOARDING_BOARD_ID}:`)) ||
    store.noServer ||
    !isAtomicIdentifier(resource.subject) ||
    /[?#]/.test(resource.subject) ||
    store.isUnhostedSubject(resource.subject) ||
    (!hasKey && !canWrite)
  )
    return null;

  return (
    <>
      <IconButton
        type='button'
        ref={triggerRef}
        title={hasKey ? 'Linked edits' : 'Link my edits'}
        aria-label={`Task activity for ${title}`}
        aria-haspopup='dialog'
        color='textLight'
        onClick={show}
      >
        <LuLink2 aria-hidden />
      </IconButton>
      {visible && (
        <TaskWorkDialog
          key={agent.subject}
          {...props}
          hasKey={hasKey}
          dialogProps={dialogProps}
        />
      )}
    </>
  );
}

function TaskWorkDialog({
  resource,
  title,
  drive,
  canWrite,
  hasKey,
  dialogProps,
}: TaskWorkProps & { hasKey: boolean; dialogProps: InternalDialogProps }) {
  const store = useStore();
  const active = useSyncExternalStore(
    store.subscribeWorkingTask,
    store.getWorkingTask,
  );
  const titleId = useId();
  const close = dialogProps.onClose;
  const linking = active === resource.subject;
  const [pending, setPending] = useState(false);
  const [entries, setEntries] = useState<TaskActivityEntry[] | null>();

  useEffect(() => {
    if (!hasKey) return;
    let cancelled = false;
    void store
      .getTaskActivity(resource.subject)
      .then(values => {
        if (!cancelled) setEntries(values);
      })
      .catch(() => {
        if (!cancelled) setEntries(null);
      });

    return () => {
      cancelled = true;
    };
  }, [store, resource.subject, hasKey]);

  function start() {
    setPending(true);
    void linkEdits()
      .catch(error => store.notifyError(error as Error))
      .finally(() => setPending(false));
  }

  async function linkEdits() {
    // The endpoint also checks the task is locally hosted and readable.
    const initiatingAgent = store.getAgent();
    await store.getTaskActivity(resource.subject);
    if (store.getAgent() !== initiatingAgent) return;
    store.stopTaskWork();
    let key = resource.get(taskSchema.properties.activityKey);

    if (!isTaskActivityKey(key)) {
      if (!canWrite) return;
      const proposed = randomTaskActivityKey();
      await resource.set(taskSchema.properties.activityKey, proposed);
      await resource.save();
      key = resource.get(taskSchema.properties.activityKey);
    }

    if (store.getAgent() === initiatingAgent && isTaskActivityKey(key)) {
      store.startTaskWork(resource.subject, drive, key);
      close(true);
    }
  }

  return (
    <Dialog
      {...dialogProps}
      width='30rem'
      labelledBy={titleId}
      disableLightDismiss={pending}
      aria-busy={pending}
    >
      <Dialog.Title>
        <h2 id={titleId}>{hasKey ? 'Linked edits' : 'Link my edits'}</h2>
      </Dialog.Title>
      <Dialog.Content>
        <Column gap='0.8rem'>
          <strong>{title}</strong>
          <span>
            {linking
              ? 'Your edits to existing items in this drive appear here until you stop.'
              : 'Show your next edits to existing items in this drive under this task until you stop.'}
          </span>
          <Hint>
            Only people with access to both items can see the link. Your time
            stays private.
          </Hint>
          {linking && <Hint>Stopping keeps earlier links.</Hint>}
          {active && !linking && (
            <span>This stops linking edits to your previous task.</span>
          )}
          {hasKey && (
            <ResourceLinkNavigationContext value={() => close(true)}>
              <Column as='section' aria-label='Task activity' gap='0.45rem'>
                <strong>Task activity</strong>
                {entries === null ? (
                  <span>Could not read task activity.</span>
                ) : !entries ? (
                  <span>Loading...</span>
                ) : entries.length === 0 ? (
                  <span>No linked edits yet.</span>
                ) : (
                  <>
                    {entries.map(entry => {
                      const date = new Date(entry.envelopeSignedAt);

                      return (
                        <ResourceRow
                          key={entry.commitId}
                          subject={entry.subject}
                          clickable
                          tabbable
                          trailing={
                            <Row center gap='0.4rem'>
                              <AgentAvatar
                                agentSubject={entry.envelopeSigner}
                                size='1.2rem'
                              />
                              <ResourceRowDescription
                                as='time'
                                dateTime={date.toISOString()}
                                title={date.toLocaleString()}
                              >
                                {toShortRelativeTime(date)}
                              </ResourceRowDescription>
                            </Row>
                          }
                        />
                      );
                    })}
                  </>
                )}
              </Column>
            </ResourceLinkNavigationContext>
          )}
        </Column>
      </Dialog.Content>
      <Dialog.Actions>
        <Button subtle disabled={pending} onClick={() => close(false)}>
          Cancel
        </Button>
        {linking ? (
          <Button
            onClick={() => {
              store.stopTaskWork();
              close(true);
            }}
          >
            Stop linking
          </Button>
        ) : (
          <Button disabled={pending} onClick={start}>
            <LuLink2 aria-hidden /> Link my edits
          </Button>
        )}
      </Dialog.Actions>
    </Dialog>
  );
}
