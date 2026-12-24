import { resourceTheme } from '@tomic/resource-ui/theme';
import { commits, useResource, useTitle } from '@tomic/react';
import { css, keyframes, styled } from 'styled-components';
import { type JSX, type ReactNode } from 'react';
import { LuMessageCircle, LuUndo2 } from 'react-icons/lu';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { TaskStateIcon } from '@tomic/resource-ui/components/TaskStateIcon';
import { Button } from '@tomic/ui/components/Button';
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

// Task titles wrap and on narrow screens the actions sit below the title.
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
  /** Right-aligned task controls, including the due date. */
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
  actions,
  taskDone,
  completing = false,
  title: givenTitle,
  linkTo,
  linkPath,
  onTitleClickCapture,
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
      </Body>
      <Side $task={isTask}>
        <CommentCount subject={subject} />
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
  0%, 60% { opacity: 1; height: var(--task-height, auto); padding-block: 0.55rem; }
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

      /* Narrow: the title gets the full width, and the actions share the
         line below it with the details. */
      @container (max-width: 24rem) {
        row-gap: 0;
        padding-block: 0.4rem 0.2rem;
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
      <input
        type='checkbox'
        checked={closed}
        disabled={readOnly || completing}
        aria-label={closed ? `Reopen ${title}` : `Done ${title}`}
        onChange={event => onChange(event.target.checked)}
      />
      <span aria-hidden>
        <TaskStateIcon done={closed} />
        {closed && !completing ? (
          <LuUndo2 />
        ) : (
          <svg viewBox='0 0 20 20' fill='none'>
            <path
              d='M5.5 10 8.5 13 14.5 7'
              pathLength='1'
              stroke='currentColor'
              strokeWidth='2.2'
              strokeLinecap='round'
              strokeLinejoin='round'
            />
          </svg>
        )}
      </span>
    </TaskToggle>
  );
}

const checkPop = keyframes`
  0% { transform: scale(0.82); }
  50% { transform: scale(1.2); }
  100% { transform: scale(1); }
`;

const drawCheck = keyframes`
  from { stroke-dashoffset: 1; }
  to { stroke-dashoffset: 0; }
`;

/* The native checkbox receives clicks and keyboard focus. The shared icon
   sits on top of it without shrinking the hit target to the SVG. */
const TaskToggle = styled.label`
  display: grid;
  place-items: center;
  margin: -0.5rem;
  --check-color: ${p => {
    const { colors } = resourceTheme(p.theme);

    return colors.success ?? colors.main;
  }};

  input {
    grid-area: 1 / 1;
    appearance: none;
    border: 0;
    background: transparent;
    margin: 0;
    width: 2.5rem;
    height: 2.5rem;
    border-radius: 50%;
    cursor: pointer;
  }

  input:disabled {
    cursor: default;
  }

  input:focus-visible {
    outline: 2px solid ${p => resourceTheme(p.theme).colors.main};
    outline-offset: -2px;
  }

  > span {
    grid-area: 1 / 1;
    pointer-events: none;
    display: grid;
    place-items: center;
    font-size: 1.15em;
    border-radius: 50%;
    color: var(--check-color);
  }

  > span > * {
    grid-area: 1 / 1;
  }

  > span > svg {
    width: 1em;
    height: 1em;
    opacity: 0;
  }

  @media (hover: hover) {
    input:enabled:hover + span {
      background: color-mix(in srgb, currentColor 9%, transparent);
      box-shadow: 0 0 0 0.3em color-mix(in srgb, currentColor 9%, transparent);
      [role='img'] {
        color: inherit;
      }
      > svg {
        opacity: 0.75;
      }
    }

    /* A failed check must still look open under the pointer. */
    ${Row}:has([role='alert']) & input:enabled:not(:checked):hover + span > svg {
      opacity: 0;
    }

    input:enabled:checked:hover + span {
      color: ${p => resourceTheme(p.theme).colors.main};
      [role='img'] {
        opacity: 0;
      }
      > svg {
        opacity: 1;
      }
    }
  }

  ${Row}[data-completing] & > span {
    background: var(--check-color);
    color: ${p => resourceTheme(p.theme).colors.bg};
    [role='img'] {
      opacity: 0;
    }
    > svg {
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: no-preference) {
    > span {
      transition: transform 120ms ease-out;
    }
    @media (hover: hover) {
      input:enabled:hover + span {
        transform: scale(1.1);
      }
    }
    input:enabled:active + span {
      transform: scale(0.9);
    }
    ${Row}[data-completing] & > span {
      animation: ${checkPop} 245ms ease-out both;
      > svg path {
        stroke-dasharray: 1;
        animation: ${drawCheck} 150ms 35ms ease-out both;
      }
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
      @container (max-width: 24rem) {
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
      @container (max-width: 24rem) {
        grid-column: 2 / -1;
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
      @container (max-width: 24rem) {
        grid-area: 2 / 2;
        align-self: center;
      }
    `}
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

      @container (max-width: 24rem) {
        grid-area: 2 / 3;
        flex-wrap: nowrap;
        gap: 0;
      }

      &:empty {
        display: none;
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
