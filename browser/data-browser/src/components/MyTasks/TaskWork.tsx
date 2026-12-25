import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { LuHistory } from 'react-icons/lu';
import {
  isTaskActivityKey,
  taskSchema,
  type TaskActivityEntry,
} from '@tomic/lib';
import {
  type Resource,
  useStore,
  useString,
  useCurrentAgent,
} from '@tomic/react';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { toShortRelativeTime } from '@tomic/resource-ui/helpers/dates/relativeDate';
import {
  ResourceRow,
  ResourceRowDescription,
} from '@tomic/resource-ui/views/ResourceRow';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { Dialog, useDialog, type InternalDialogProps } from '../Dialog';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';
import { supportsTaskActivity } from '../../helpers/tasks/taskTimer';

/** `show` is missing for a task that no edits can be linked to. */
export function useTaskHistory(
  resource: Resource,
  title: string,
  triggerRef: RefObject<HTMLButtonElement | null>,
) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const [dialogProps, show, , visible] = useDialog({ triggerRef });
  const [key] = useString(resource, taskSchema.properties.activityKey);
  if (
    !agent ||
    !isTaskActivityKey(key) ||
    !supportsTaskActivity(store, resource)
  )
    return {};

  return {
    show,
    dialog: visible && (
      <TaskHistory
        key={agent.subject + resource.subject}
        subject={resource.subject}
        title={title}
        dialogProps={dialogProps}
      />
    ),
  };
}

export function TaskHistoryButton({
  resource,
  title,
}: {
  resource: Resource;
  title: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { show, dialog } = useTaskHistory(resource, title, triggerRef);
  if (!show) return null;

  return (
    <>
      <IconButton
        type='button'
        ref={triggerRef}
        title='View linked edits'
        aria-label={`Task activity for ${title}`}
        aria-haspopup='dialog'
        color='textLight'
        onClick={show}
      >
        <LuHistory aria-hidden />
      </IconButton>
      {dialog}
    </>
  );
}

function TaskHistory({
  subject,
  title,
  dialogProps,
}: {
  subject: string;
  title: string;
  dialogProps: InternalDialogProps;
}) {
  const store = useStore();
  const titleId = useId();
  const close = dialogProps.onClose;
  const [entries, setEntries] = useState<TaskActivityEntry[] | null>();

  useEffect(() => {
    let cancelled = false;
    void store
      .getTaskActivity(subject)
      .then(values => {
        if (!cancelled) setEntries(values);
      })
      .catch(() => {
        if (!cancelled) setEntries(null);
      });

    return () => {
      cancelled = true;
    };
  }, [store, subject]);

  return (
    <Dialog {...dialogProps} width='32rem' labelledBy={titleId}>
      <Dialog.Title>
        <h2 id={titleId}>Task activity</h2>
      </Dialog.Title>
      <Dialog.Content>
        <Column gap='0.75rem'>
          <strong>{title}</strong>
          <small>Only people with access to both items can see the link.</small>
          <ResourceLinkNavigationContext value={() => close(true)}>
            <Column as='section' aria-label='Task activity' gap='0.45rem'>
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
        </Column>
      </Dialog.Content>
    </Dialog>
  );
}
