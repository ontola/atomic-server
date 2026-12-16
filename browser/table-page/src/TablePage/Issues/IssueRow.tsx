import { resourceTheme } from '@tomic/resource-ui/theme';
import { commits, useResource, useTitle } from '@tomic/react';
import { styled } from 'styled-components';
import { type JSX, type ReactNode } from 'react';
import { FaRegCircle, FaRegCircleCheck, FaRegComment } from 'react-icons/fa6';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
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
  /** Shown in the line under the title instead of `opened …`: My tasks puts
   *  the due date and the drive there. */
  meta?: ReactNode;
  /** My tasks also accepts completed-at without a status column. Its
   *  Done/Reopen action stays visible even when the row isn't hovered. */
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

  const closed = taskDone ?? isIssueClosed(model, status);
  const closeLabel = taskDone === undefined ? 'Close' : 'Done';
  const pills = statusPills(model, status);
  const opened =
    typeof createdAt === 'number' ? formatTimeAgo(new Date(createdAt)) : '';
  const shownNumber = typeof number === 'number' ? number : undefined;

  return (
    <Row data-testid='issue-row' data-closed={closed || undefined}>
      <StateIcon
        role='img'
        $closed={closed}
        aria-label={closed ? (taskDone ? 'Done' : 'Closed') : 'Open'}
      >
        {closed ? (
          <FaRegCircleCheck aria-hidden />
        ) : (
          <FaRegCircle aria-hidden />
        )}
      </StateIcon>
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
      <Side>
        {count > 0 && (
          <Comments
            $unseen={hasUnseen}
            title={plural(count, ['# comment', '# comments'])}
          >
            <FaRegComment aria-hidden /> {count}
          </Comments>
        )}
        {!readOnly && (
          <ToggleButton
            $alwaysVisible={taskDone !== undefined}
            subtle
            type='button'
            // The visible word alone is ambiguous in a list of them.
            aria-label={closed ? `Reopen ${title}` : `${closeLabel} ${title}`}
            onClick={() => void onToggleClosed(subject, !closed)}
          >
            {closed ? 'Reopen' : closeLabel}
          </ToggleButton>
        )}
      </Side>
    </Row>
  );
}

const ToggleButton = styled(Button)<{ $alwaysVisible: boolean }>`
  opacity: ${p => (p.$alwaysVisible ? 1 : 0)};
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

const Row = styled.li`
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  padding: 0.55rem 0.9rem;
  border-top: 1px solid ${p => resourceTheme(p.theme).colors.bg2};

  &:hover,
  &:focus-within {
    background: ${p => resourceTheme(p.theme).colors.bg1};
  }

  &:hover ${ToggleButton}, &:focus-within ${ToggleButton} {
    opacity: 1;
  }
`;

const StateIcon = styled.span<{ $closed: boolean }>`
  display: inline-flex;
  margin-top: 0.15rem;
  font-size: 1.05em;
  flex-shrink: 0;
  color: ${p => {
    const { colors } = resourceTheme(p.theme);

    return p.$closed ? (colors.success ?? colors.main) : colors.textLight;
  }};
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

const Side = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-shrink: 0;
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
