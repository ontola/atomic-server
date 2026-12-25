import { resourceTheme } from '@tomic/resource-ui/theme';
import { commits, useResource, useTitle } from '@tomic/react';
import { css, keyframes, styled } from 'styled-components';
import { type JSX, type ReactNode } from 'react';
import { LuMessageCircle } from 'react-icons/lu';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { TaskStateIcon } from '@tomic/resource-ui/components/TaskStateIcon';
import { Button } from '@tomic/ui/components/Button';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Tag } from '@tomic/resource-ui/components/Tag/index';
import { formatTimeAgo } from '@tomic/resource-ui/helpers/formatTimeAgo';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import { useRightPanel } from '@tomic/resource-ui/context/RightPanelContext';
import {
  isIssueClosed,
  statusPills,
  type IssueStatusModel,
} from './issueStatus.js';

export const TASK_COMPLETION_MS = 420;

/** A task row in a phone-sized list: the title, then one line of details, with
 * the actions beside both. */
export const NARROW_TASK_ROW = '@container (max-width: 28rem)';

// Task titles wrap, so rows differ in height.
// Measure only the row leaving the list so the rows below slide into place.
function measureExit(row: HTMLLIElement | null) {
  if (row) row.style.setProperty('--task-height', `${row.offsetHeight}px`);
}

interface IssueRowProps {
  subject: string;
  /** What decides open vs closed, and which status tags earn a pill. */
  model: IssueStatusModel;
  /** An integer column holding the issue's number, when the table has one. */
  numberProp: string | undefined;
  readOnly: boolean;
  onToggleClosed: (subject: string, closed: boolean) => void | Promise<void>;
  /** Shown under the title, e.g. the task's project and drive. */
  meta?: ReactNode;
  /** A message below the row's details, such as a failed save. */
  notice?: ReactNode;
  /** Counts, such as progress, then the due date. Beside the actions, but in a narrow row at the end
   * of the details line, where they stay whole and only `meta` shrinks. */
  details?: ReactNode;
  /** Right-aligned task controls. */
  actions?: ReactNode;
  /** My tasks also accepts completed-at without a status column. */
  taskDone?: boolean;
  /** Show the check in place before My tasks moves the row to Done. */
  completing?: boolean;
  /** For a row without a name, such as a message: what to call it. */
  title?: string;
  /** Where the title links to, when not the row itself (a message's chat). */
  linkTo?: string;
  /** Optional in-app destination, including assignment context. */
  linkPath?: string;
  onTitleClickCapture?: React.MouseEventHandler<HTMLAnchorElement>;
  /** A menu for the whole row. Other links in it keep their own. */
  onContextMenu?: React.MouseEventHandler;
}

/**
 * One line of the issue list: state icon, title, any non-default status as a
 * pill, then `#number opened …` underneath and the comment count on the right.
 * The title links to the issue's own page. Its count opens that thread in
 * place, including when a task's title links to a different resource.
 */
export function IssueRow({
  subject,
  model,
  numberProp,
  readOnly,
  onToggleClosed,
  meta,
  notice,
  details,
  actions,
  taskDone,
  completing = false,
  title: givenTitle,
  linkTo,
  linkPath,
  onTitleClickCapture,
  onContextMenu,
}: IssueRowProps): JSX.Element {
  const resource = useResource(subject);
  const [ownTitle] = useTitle(resource);
  const title = givenTitle ?? ownTitle;
  // `useResource` re-renders on any change to the row, so plain reads are
  // live: a status flipped from the issue page or by a sync shows up here.
  const status = resource.get(model.property);
  const createdAt = resource.get(commits.properties.createdAt);
  const number = numberProp ? resource.get(numberProp) : undefined;

  const isTask = taskDone !== undefined;
  const closed = completing || (taskDone ?? isIssueClosed(model, status));
  const pills = statusPills(model, status);
  const opened =
    typeof createdAt === 'number' ? formatTimeAgo(new Date(createdAt)) : '';
  const shownNumber = typeof number === 'number' ? number : undefined;

  return (
    <Row
      ref={completing ? measureExit : undefined}
      $task={isTask}
      data-testid='issue-row'
      data-closed={closed || undefined}
      data-completing={completing || undefined}
      onContextMenu={onContextMenu}
    >
      {isTask ? (
        <TaskCheckbox
          title={title}
          closed={closed}
          readOnly={readOnly}
          completing={completing}
          onChange={done => void onToggleClosed(subject, done)}
        />
      ) : (
        <StateIcon done={closed} issue />
      )}
      <Body $task={isTask}>
        <TitleLine $task={isTask}>
          <TitleLink
            subject={linkPath ? undefined : (linkTo ?? subject)}
            about={linkTo ?? subject}
            path={linkPath}
            onClickCapture={onTitleClickCapture}
            // Replaces the menu that a link opens for its target.
            onContextMenu={onContextMenu}
          >
            {title}
          </TitleLink>
          {pills.map(tag => (
            <Tag key={tag} subject={tag} />
          ))}
        </TitleLine>
        <Meta $task={isTask}>
          {shownNumber !== undefined && <span>#{shownNumber}</span>}
          {meta ?? (opened && <span>opened {opened}</span>)}
        </Meta>
        {notice && <NoticeLine>{notice}</NoticeLine>}
      </Body>
      <Side $task={isTask}>
        <Details $task={isTask}>
          <CommentCount subject={subject} />
          {details}
        </Details>
        {actions}
        {!isTask && !readOnly && (
          <ToggleButton
            subtle
            type='button'
            aria-label={closed ? `Reopen ${title}` : `Close ${title}`}
            onClick={() => void onToggleClosed(subject, !closed)}
          >
            {closed ? 'Reopen' : 'Close'}
          </ToggleButton>
        )}
      </Side>
    </Row>
  );
}

function CommentCount({ subject }: { subject: string }) {
  const { count, hasUnseen } = useCommentCount(subject);
  const { activePanel, commentSubject, toggleCommentsFor } = useRightPanel();
  if (count <= 0) return null;
  const label = plural(count, ['# comment', '# comments']);

  return (
    <Comments
      type='button'
      size='1rem'
      color={hasUnseen ? 'main' : 'textLight'}
      data-testid='issue-comments-button'
      title={label}
      aria-label={label}
      aria-expanded={activePanel === 'comments' && commentSubject === subject}
      onClick={event => {
        event.stopPropagation();
        toggleCommentsFor(subject);
      }}
    >
      <LuMessageCircle aria-hidden />
      <span>{count}</span>
    </Comments>
  );
}

const ToggleButton = styled(Button)`
  opacity: 0;
  transition: opacity 0.1s;
  padding-block: 0.15rem;
  font-size: 0.85em;

  &:focus-visible {
    opacity: 1;
  }

  /* No hover on touch screens: keep it reachable. */
  @media (hover: none) {
    opacity: 1;
  }
`;

const exitTask = keyframes`
  0%, 60% { opacity: 1; height: var(--task-height, auto); padding-block: var(--task-padding, 0.55rem); }
  90% { opacity: 0; }
  100% { opacity: 0; height: 0; padding-block: 0; }
`;

const Row = styled.li<{ $task: boolean }>`
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  padding: 0.55rem 0.9rem;
  border-top: 1px solid ${p => resourceTheme(p.theme).colors.bg2};

  ${p =>
    p.$task &&
    css`
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;

      /* Checkbox, meta, details, the space left, then one column per action.
         The row bleeds into the page's margin, so that the checkbox lines up
         with the headings. */
      ${NARROW_TASK_ROW} {
        --task-padding: 0.4rem;
        grid-template-columns:
          auto minmax(0, auto) auto minmax(0, 1fr)
          auto auto;
        /* A title alone is centered in a row as tall as its controls. */
        align-content: center;
        min-height: 2.5rem;
        gap: 0;
        padding: var(--task-padding) 0.75rem;
        border-top: none;
        isolation: isolate;
        overflow-x: clip;

        && {
          margin-inline: -0.75rem;
        }
      }
    `}

  &:hover,
  &:focus-within {
    background: ${p => resourceTheme(p.theme).colors.bg1};
  }

  &:hover ${ToggleButton}, &:focus-within ${ToggleButton} {
    opacity: 1;
  }

  @media (prefers-reduced-motion: no-preference) {
    &[data-completing] {
      pointer-events: none;
      box-sizing: border-box;
      overflow: clip;
      animation: ${exitTask} ${TASK_COMPLETION_MS}ms ease-in-out both;
    }
  }
`;

export function TaskCheckbox({
  title,
  closed,
  readOnly,
  completing,
  onChange,
}: {
  title: string;
  closed: boolean;
  readOnly: boolean;
  completing?: boolean;
  onChange: (done: boolean) => void;
}) {
  return (
    <TaskToggle>
      <Checkbox
        task
        checked={closed}
        disabled={readOnly || completing}
        aria-label={closed ? `Reopen ${title}` : `Done ${title}`}
        onChange={onChange}
      />
    </TaskToggle>
  );
}

const checkPop = keyframes`
  0% { transform: scale(0.82); }
  50% { transform: scale(1.2); }
  100% { transform: scale(1); }
`;

/* The label is the hit target; the negative margin keeps it out of the row's
   layout. */
const TaskToggle = styled.label`
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 2.5rem;
  height: 2.5rem;
  margin: -0.5rem;
  cursor: pointer;

  ${Row} > & {
    ${NARROW_TASK_ROW} {
      grid-area: 1 / 1;
      margin-inline: -0.6875rem 0;
    }
  }

  &:has(:disabled) {
    cursor: default;
  }

  ${Row}[data-completing] & > input {
    opacity: 1;

    @media (prefers-reduced-motion: no-preference) {
      animation: ${checkPop} 245ms ease-out both;
    }
  }
`;

const StateIcon = styled(TaskStateIcon)`
  margin-top: 0.15rem;
  font-size: 1.05em;
`;

const Body = styled.div<{ $task: boolean }>`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;

  ${p =>
    p.$task &&
    css`
      ${NARROW_TASK_ROW} {
        display: contents;
      }
    `}
`;

const TitleLine = styled.div<{ $task: boolean }>`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;

  ${p =>
    p.$task &&
    css`
      ${NARROW_TASK_ROW} {
        grid-area: 1 / 2 / auto / 5;
        flex-wrap: nowrap;
        align-items: flex-start;

        & > a {
          display: -webkit-box;
          overflow: hidden;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          /* Above the hit area of the controls on the line below. */
          position: relative;
          z-index: 1;
        }

        & > :not(a) {
          flex-shrink: 0;
          font-size: 0.75rem;
          line-height: 1.25rem;
          padding-block: 0;
        }
      }
    `}
`;

const TitleLink = styled(AtomicLink)`
  font-weight: 600;
  color: ${p => resourceTheme(p.theme).colors.text};
  text-decoration: none;
  overflow-wrap: anywhere;

  ${Row}[data-completing] & {
    text-decoration: line-through;
    color: ${p => resourceTheme(p.theme).colors.textLight};
  }

  &:hover {
    color: ${p => resourceTheme(p.theme).colors.main};
    text-decoration: underline;
  }
`;

const Meta = styled.div<{ $task: boolean }>`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.1rem 0.5rem;
  overflow-wrap: anywhere;
  font-size: 0.8em;
  color: ${p => resourceTheme(p.theme).colors.textLight};

  ${p =>
    p.$task &&
    css`
      ${NARROW_TASK_ROW} {
        grid-area: 2 / 2;
        flex-wrap: nowrap;
        min-width: 0;
        overflow: hidden;
        line-height: 1.25rem;
        padding-inline-end: 0.5rem;

        &:empty {
          display: none;
        }
      }
    `}
`;

const NoticeLine = styled.div`
  font-size: 0.8em;

  ${NARROW_TASK_ROW} {
    grid-area: 3 / 2 / auto / -1;
  }
`;

const Side = styled.div<{ $task: boolean }>`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-shrink: 0;

  ${p =>
    p.$task &&
    css`
      align-self: center;
      justify-content: flex-end;
      flex-wrap: wrap;
      min-width: 0;
      gap: 0.25rem;

      ${NARROW_TASK_ROW} {
        display: contents;

        /* The actions, centered beside both lines. */
        & > button {
          grid-row: 1 / 3;
          align-self: center;
          min-width: 2.5rem;
          min-height: 2.5rem;
          margin-block: -0.5rem;
        }

        & > button:last-of-type {
          margin-inline-end: -0.75rem;
        }

        /* A clock takes no more room than it needs: without the second icon
           in front of it, and its button in line with those of other rows. */
        & > button:has(time) {
          padding-inline: 0 0.75rem;

          & > svg:first-child {
            display: none;
          }
        }
      }
    `}
`;

const Details = styled.div<{ $task: boolean }>`
  display: contents;

  ${p =>
    p.$task &&
    css`
      ${NARROW_TASK_ROW} {
        grid-area: 2 / 3;
        display: flex;
        align-items: center;
        gap: 0.4rem;
        font-size: 0.8em;
        white-space: nowrap;

        /* As tall as a finger, without making the line taller. */
        & button {
          position: relative;
          gap: 0.25rem;
          height: 1.25rem;
          min-width: 0;
          min-height: 0;
          padding: 0;
          font-size: inherit;

          svg {
            font-size: 0.9rem;
          }

          &::after {
            content: '';
            position: absolute;
            inset: -0.625rem 0 -0.625rem auto;
            width: max(100%, 2.5rem);
          }
        }
      }
    `}
`;

const Comments = styled(IconButton)`
  && {
    aspect-ratio: auto;
    grid-auto-flow: column;
    gap: 0.35rem;
  }
  span {
    font-size: 0.82rem;
    font-variant-numeric: tabular-nums;
  }
  &&:hover,
  &&:focus-visible,
  &&[aria-expanded='true'] {
    color: ${p => resourceTheme(p.theme).colors.main};
    background: ${p => resourceTheme(p.theme).colors.mainSelectedBg};
  }
  @media (pointer: coarse) {
    min-height: 2.5rem;
  }
`;
