import type { PropsWithChildren } from 'react';
import { styled } from 'styled-components';
import {
  useCanWrite,
  useCurrentAgent,
  useTitle,
  type Resource,
} from '@tomic/react';
import { COMPACT_DIALOG } from '@tomic/resource-ui/components/Dialog/index';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';
import { TaskCheckbox } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { LAYOUT_CONTAINER } from '@tomic/ui/helpers/containers';
import { useTaskCompletion } from './useTaskCompletion';

/** A task's title behind the circle that completes it, on its own page and in
 * its open row. */
export function TaskTitle({
  resource,
  children,
}: PropsWithChildren<{ resource: Resource }>) {
  const [agent] = useCurrentAgent();
  const canWrite = useCanWrite(resource) && !!agent;
  const [title] = useTitle(resource);
  const { done } = useTaskProgress(resource);
  const { toggle, notice } = useTaskCompletion(resource, done, canWrite);

  return (
    <Heading data-testid='task-title'>
      <FirstLine>
        <TaskCheckbox
          title={title}
          closed={done}
          onChange={toggle}
          readOnly={!canWrite}
        />
      </FirstLine>
      <div>{children}</div>
      {notice}
    </Heading>
  );
}

const Heading = styled.div`
  /* The height of one line of the title: see EditableTitle and the dialog. */
  --title-line: calc(${p => p.theme.fontSizeH1}rem * 1.1);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: 0.75rem;
  flex: 1;
  min-width: 0;

  h1 {
    margin: 0;
    line-height: 1.1;
  }

  > [role='alert'] {
    grid-column: 1 / -1;
  }

  @container ${LAYOUT_CONTAINER} (max-width: 500px) {
    --title-line: calc(1.35rem * 1.1);
  }

  header & {
    --title-line: calc(${p => p.theme.fontSizeH1}rem * 1.25);

    :is(h1, textarea) {
      line-height: 1.25;
    }

    @media ${COMPACT_DIALOG} {
      --title-line: calc(1.1rem * 1.25);
    }
  }
`;

const FirstLine = styled.span`
  display: flex;
  align-items: center;
  height: var(--title-line);
`;
