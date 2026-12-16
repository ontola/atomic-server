import { resourceTheme } from '@tomic/resource-ui/theme';
import { commits, useResource, useTitle } from '@tomic/react';
import { css, styled } from 'styled-components';
import { type JSX, type ReactNode } from 'react';
import { FaRegComment } from 'react-icons/fa6';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { TaskStateIcon } from '@tomic/resource-ui/components/TaskStateIcon';
import { Button } from '@tomic/ui/components/Button';
import { Tag } from '@tomic/resource-ui/components/Tag/index';
import { formatTimeAgo } from '@tomic/resource-ui/helpers/formatTimeAgo';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import {
  isIssueClosed,
  statusPills,
  type IssueStatusModel,
} from './issueStatus.js';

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
  /** For a row without a name, such as a message: what to call it. */
  title?: string;
  /** Where the title links to, when not the row itself (a message's chat). */
  linkTo?: string;
}

/**
 * One line of the issue list: state icon, title, any non-default status as a
 * pill, then `#number opened …` underneath and the comment count on the right.
 * The title links to the issue's own page, where its description and the
 * Comments panel live — the list stays a list.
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
  title: givenTitle,
  linkTo,
}: IssueRowProps): JSX.Element {
  const resource = useResource(subject);
  const [ownTitle] = useTitle(resource);
  const title = givenTitle ?? ownTitle;
  // `useResource` re-renders on any change to the row, so plain reads are
  // live: a status flipped from the issue page or by a sync shows up here.
  const status = resource.get(model.property);
  const createdAt = resource.get(commits.properties.createdAt);
  const number = numberProp ? resource.get(numberProp) : undefined;
  const { count, hasUnseen } = useCommentCount(subject);

  const isTask = taskDone !== undefined;
  const closed = taskDone ?? isIssueClosed(model, status);
  const pills = statusPills(model, status);
  const opened =
    typeof createdAt === 'number' ? formatTimeAgo(new Date(createdAt)) : '';
  const shownNumber = typeof number === 'number' ? number : undefined;

  return (
    <Row
      $task={isTask}
      data-testid='issue-row'
      data-closed={closed || undefined}
    >
      {isTask ? (
        <TaskToggle>
          <input
            type='checkbox'
            checked={closed}
            disabled={readOnly}
            aria-label={closed ? `Reopen ${title}` : `Done ${title}`}
            onChange={event =>
              void onToggleClosed(subject, event.target.checked)
            }
          />
          <span aria-hidden>
            <TaskStateIcon done={closed} />
          </span>
        </TaskToggle>
      ) : (
        <StateIcon done={closed} issue />
      )}
      <Body>
        <TitleLine>
          <TitleLink subject={linkTo ?? subject}>{title}</TitleLink>
          {pills.map(tag => (
            <Tag key={tag} subject={tag} />
          ))}
        </TitleLine>
        <Meta>
          {shownNumber !== undefined && <span>#{shownNumber}</span>}
          {meta ?? (opened && <span>opened {opened}</span>)}
        </Meta>
      </Body>
      <Side $task={isTask}>
        {count > 0 && (
          <Comments
            $unseen={hasUnseen}
            title={plural(count, ['# comment', '# comments'])}
          >
            <FaRegComment aria-hidden /> {count}
          </Comments>
        )}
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
      row-gap: 0.25rem;

      @container (max-width: 24rem) {
        grid-template-columns: auto minmax(0, 1fr);
      }
    `}

  &:hover,
  &:focus-within {
    background: ${p => resourceTheme(p.theme).colors.bg1};
  }

  &:hover ${ToggleButton}, &:focus-within ${ToggleButton} {
    opacity: 1;
  }
`;

/* The native checkbox receives clicks and keyboard focus. The shared icon
   sits on top of it without shrinking the hit target to the SVG. */
const TaskToggle = styled.label`
  display: grid;
  place-items: center;
  margin: -0.5rem;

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

  input:enabled:hover {
    background: ${p => resourceTheme(p.theme).colors.mainSelectedBg};
  }

  input:focus-visible {
    outline: 2px solid ${p => resourceTheme(p.theme).colors.main};
    outline-offset: -2px;
  }

  > span {
    grid-area: 1 / 1;
    pointer-events: none;
    display: flex;
    font-size: 1.15em;
  }
`;

const StateIcon = styled(TaskStateIcon)`
  margin-top: 0.15rem;
  font-size: 1.05em;
`;

const Body = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
`;

const TitleLine = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;
`;

const TitleLink = styled(AtomicLink)`
  font-weight: 600;
  color: ${p => resourceTheme(p.theme).colors.text};
  text-decoration: none;
  overflow-wrap: anywhere;

  &:hover {
    color: ${p => resourceTheme(p.theme).colors.main};
    text-decoration: underline;
  }
`;

const Meta = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.1rem 0.5rem;
  overflow-wrap: anywhere;
  font-size: 0.8em;
  color: ${p => resourceTheme(p.theme).colors.textLight};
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
        grid-column: 2;
      }

      &:empty {
        display: none;
      }
    `}
`;

const Comments = styled.span<{ $unseen: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.85em;
  color: ${p =>
    p.$unseen
      ? resourceTheme(p.theme).colors.main
      : resourceTheme(p.theme).colors.textLight};
`;
