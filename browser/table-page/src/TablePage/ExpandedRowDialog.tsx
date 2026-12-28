import { useResourceSnapshot, type Resource } from '@tomic/react';
import { useIsTaskRow } from '@tomic/resource-ui/hooks/useTaskDone';
import { useIsUnsavedDraft } from './draftRow.js';
import { Suspense, useEffect, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaEllipsisVertical, FaExpand } from 'react-icons/fa6';
import {
  Dialog,
  DIALOG_MEDIA_BREAK_POINT,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import AllProps from '@tomic/resource-ui/components/AllProps';
import { useTableEditorContext } from '@tomic/table';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useResourceContextMenu } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import {
  useNavigateWithTransition,
  useOptionalResourceUIHost,
  useResourceNavigation,
  type ResourceUIHost,
} from '@tomic/resource-ui/ResourceUIHost';
import { SHOWN_ELSEWHERE_PROPS } from '@tomic/resource-ui/helpers/hiddenProperties';
import { rowIsCommentable } from './RowCommentButton.js';
import {
  CalendarRowFields,
  readRowRepeat,
  type CalendarRowContext,
} from './Calendar/CalendarRowFields.js';

interface ExpandedRowDialogProps {
  subject: string;
  open: boolean;
  bindOpen: (open: boolean) => void;
  /** The row's calendar fields (Repeat), shown instead of their raw values.
   * Both the calendar and the table view pass them. */
  calendar?: CalendarRowContext;
}

export function ExpandedRowDialog({
  subject,
  open,
  bindOpen,
  calendar,
}: ExpandedRowDialogProps): JSX.Element {
  const { tableRef } = useTableEditorContext();
  const host = useOptionalResourceUIHost();
  const RowComments = host?.RowComments;
  const { resource, loading, error } = useResourceSnapshot(subject);
  const isDraft = useIsUnsavedDraft(resource);
  const taskRow = useIsTaskRow(resource);
  const TaskFields = host?.TaskFields;
  const showComments =
    !!RowComments &&
    !loading &&
    !error &&
    rowIsCommentable({
      new: isDraft,
      subject: resource.subject,
    });
  const [dialogProps, show, , isOpen] = useDialog({
    bindShow: bindOpen,
    triggerRef: tableRef,
  });

  // The Repeat field stands in for the recurrence property's JSON editor,
  // unless the row has no day to repeat from: then the JSON stays.
  const repeatProp =
    calendar?.recurrenceProp &&
    readRowRepeat(subject, prop => resource.get(prop), calendar).anchor
      ? calendar.recurrenceProp.subject
      : undefined;

  useEffect(() => {
    if (open) {
      show();
    }
  }, [open, show]);

  // A closed dialog stays mounted (for its open animation), so it renders
  // nothing: no second editable title on the page behind it.
  return (
    <Dialog {...dialogProps}>
      {isOpen && (
        <>
          <DialogTitle>
            <DialogHeader
              resource={resource}
              TaskTitle={taskRow && !isDraft ? host?.TaskTitle : undefined}
              close={() => bindOpen(false)}
            />
          </DialogTitle>
          <DialogContent>
            {calendar && (
              <CalendarRowFields subject={subject} calendar={calendar} />
            )}
            {taskRow && !isDraft && TaskFields ? (
              <Suspense>
                <TaskFields
                  resource={resource}
                  except={repeatProp ? [repeatProp] : []}
                />
              </Suspense>
            ) : (
              <AllProps
                editable
                columns
                labelByName
                resource={resource}
                except={[
                  ...SHOWN_ELSEWHERE_PROPS,
                  ...(repeatProp ? [repeatProp] : []),
                ]}
              />
            )}
            {showComments && <RowComments key={subject} subject={subject} />}
          </DialogContent>
        </>
      )}
    </Dialog>
  );
}

/** The row's title, with a way to its own page and its resource menu. */
function DialogHeader({
  resource,
  TaskTitle,
  close,
}: {
  resource: Resource;
  TaskTitle: ResourceUIHost['TaskTitle'];
  close: () => void;
}): JSX.Element {
  const { openResourceMenu } = useResourceContextMenu();
  const { constructOpenURL } = useResourceNavigation();
  const navigate = useNavigateWithTransition();
  const title = <EditableTitle resource={resource} />;

  return (
    <Header>
      {TaskTitle ? <TaskTitle resource={resource}>{title}</TaskTitle> : title}
      <HeaderActions>
        <IconButton
          title='Open as page'
          onClick={() => {
            close();
            void navigate(constructOpenURL(resource.subject));
          }}
        >
          <FaExpand aria-hidden />
        </IconButton>
        <IconButton
          title='More'
          aria-haspopup='menu'
          onClick={e => {
            // Open below the button, like a menu button, not at the cursor.
            const rect = e.currentTarget.getBoundingClientRect();
            openResourceMenu(resource.subject, {
              clientX: rect.left,
              clientY: rect.bottom,
              preventDefault: () => undefined,
              stopPropagation: () => undefined,
            } as React.MouseEvent);
          }}
        >
          <FaEllipsisVertical aria-hidden />
        </IconButton>
      </HeaderActions>
    </Header>
  );
}

const Header = styled.div`
  display: flex;
  align-items: start;
  gap: 1rem;
  min-width: 0;

  & > h1 {
    margin-block: 0;
    min-width: 0;
  }

  @media (max-width: ${DIALOG_MEDIA_BREAK_POINT}) {
    gap: 0.25rem;
  }
`;

const HeaderActions = styled.div`
  display: flex;
  gap: 0.25rem;
  margin-inline-start: auto;
  flex-shrink: 0;

  @media (max-width: ${DIALOG_MEDIA_BREAK_POINT}) {
    /* In line with the close button and the title's first line. */
    margin-block-start: -0.3rem;
  }
`;
