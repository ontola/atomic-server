import { resourceTheme } from '@tomic/resource-ui/theme';
import { useContext, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaMessage, FaRegMessage } from 'react-icons/fa6';
import {
  taskSchema,
  unknownSubject,
  useArray,
  useMemberFromCollection,
  useResource,
  type Collection,
  type Resource,
} from '@tomic/react';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { useRightPanel } from '@tomic/resource-ui/context/RightPanelContext';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import { TablePageContext } from './tablePageContext.js';
import { useAssigneeName } from './TaskAssignees.js';
import { useIsUnsavedDraft } from './draftRow.js';

/**
 * The comment bubble in a table row's gutter, like Notion's. A row is a
 * resource of its own, so its thread is the ordinary one: Messages whose
 * `about` points at the row. Clicking opens that thread in the shared comments
 * panel; clicking the row whose thread is already up closes it again.
 *
 * Mounted by the grid for every visible row via
 * `FancyTableProps.RowHeaderAddonComponent`, which hands it nothing but the row
 * index — the mapping from index to resource comes from the table page.
 */
export function RowCommentButton({
  rowIndex,
}: {
  rowIndex: number;
}): JSX.Element | null {
  const { rowSource } = useContext(TablePageContext);
  const source = rowSource(rowIndex);

  if (!source) {
    return null;
  }

  // The two kinds of row reach their resource by different routes, so each gets
  // the hook the grid itself uses for it.
  return source.kind === 'member' ? (
    <MemberRowComments collection={source.collection} index={source.index} />
  ) : (
    <SessionRowComments rowKey={source.key} />
  );
}

function MemberRowComments({
  collection,
  index,
}: {
  collection: Collection;
  index: number;
}): JSX.Element | null {
  const resource = useMemberFromCollection(collection, index);

  return resource.subject === unknownSubject ? null : (
    <RowGutter resource={resource} />
  );
}

/** A row added this session: local until the user types into it and it is
 *  saved. Only then is there something to comment on. Older builds keep it
 *  under a `_new:` key until then; current tables pre-mint draft rows with
 *  their final subject (`store.newResource({ deferGenesis: true })`), so the
 *  subject alone no longer tells a draft apart: `resource.new` does. */
function SessionRowComments({
  rowKey,
}: {
  rowKey: string;
}): JSX.Element | null {
  const resource = useResource(rowKey, NEW_RESOURCE_OPTS);
  const isDraft = useIsUnsavedDraft(resource);

  return rowIsCommentable({ new: isDraft, subject: resource.subject }) ? (
    <RowGutter resource={resource} />
  ) : null;
}

/**
 * Whether a row exists to comment on: saved, not a draft. Develop pre-mints
 * draft rows with their final subject, so the old `_new:` key is not enough
 * on its own; an unsaved resource is `new` until its first save.
 */
export function rowIsCommentable(row: {
  new: boolean;
  subject: string;
}): boolean {
  return !row.new && !row.subject.startsWith('_new:');
}

/** Matches TableNewRow: resolve the placeholder locally, never fetch it. */
const NEW_RESOURCE_OPTS = { newResource: true };

/** Assign writes to the row itself, including on tables without a task schema.
 * Read the already loaded row instead of querying tasks for each visible row. */
function RowGutter({ resource }: { resource: Resource }) {
  const { assigneesVisible } = useContext(TablePageContext);
  const [agents] = useArray(resource, taskSchema.properties.assignees);
  // Keep the thread subscribed across assignment changes.
  const comments = useCommentCount(resource.subject);
  const row = { subject: resource.subject, ...comments };

  if (assigneesVisible || !agents.length) {
    return <RowCommentBubble {...row} />;
  }

  return <AssignedRowBubble {...row} agents={agents} />;
}

type RowComments = ReturnType<typeof useCommentCount> & { subject: string };

function AssignedRowBubble({
  agents,
  ...row
}: RowComments & { agents: string[] }) {
  const name = useAssigneeName(agents[0]);
  const assignedTo = /* @wc-include */ 'Assigned to';
  const others = agents.length > 1 ? ` +${agents.length - 1}` : '';

  return (
    <RowCommentBubble
      {...row}
      assignment={{
        agent: agents[0],
        name,
        label: `${assignedTo} ${name}${others}`,
      }}
    />
  );
}

function RowCommentBubble({
  subject,
  count,
  hasUnseen,
  assignment,
}: RowComments & {
  assignment?: { agent: string; name: string; label: string };
}): JSX.Element {
  const { activePanel, commentSubject, toggleCommentsFor } = useRightPanel();
  const isShowing = activePanel === 'comments' && commentSubject === subject;

  // Empty, unassigned rows only show the button on hover or focus.
  const persistent = !!assignment || count > 0 || isShowing;
  const commentLabel =
    count === 0
      ? 'Comment on this row'
      : hasUnseen
        ? `Row comments (${count}), unread`
        : `Row comments (${count})`;
  const label = assignment
    ? `${assignment.label} · ${commentLabel}`
    : commentLabel;
  const countText = count > 99 ? '99+' : count;

  return (
    <Bubble
      type='button'
      tabIndex={0}
      data-row-affordance
      data-assigned={assignment ? '' : undefined}
      data-persistent={persistent ? '' : undefined}
      data-unseen={hasUnseen ? '' : undefined}
      data-showing={isShowing ? '' : undefined}
      data-testid='row-comment-button'
      aria-expanded={isShowing}
      aria-label={label}
      title={label}
      onClick={() => toggleCommentsFor(subject)}
    >
      <span aria-hidden='true'>
        {assignment ? (
          <>
            <span data-testid='row-assignment-button'>
              <AgentAvatar
                agentSubject={assignment.agent}
                displayName={assignment.name}
                size={count > 0 ? '1.25rem' : '1.5rem'}
              />
            </span>
            {count > 0 && <CommentBadge>{countText}</CommentBadge>}
          </>
        ) : (
          <>
            {count > 0 ? <FaMessage /> : <FaRegMessage />}
            {count > 0 && countText}
          </>
        )}
      </span>
    </Bubble>
  );
}

const Bubble = styled.button`
  display: grid;
  place-items: center;
  border: none;
  cursor: pointer;
  padding: 0;
  border-radius: ${p => resourceTheme(p.theme).radius};
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  background: transparent;
  color: ${p => resourceTheme(p.theme).colors.textLight};

  & > span {
    display: flex;
    align-items: center;
    gap: 0.2rem;
    position: relative;
  }

  &[data-assigned] > span {
    gap: 0;
  }

  /* Let the button's full label win over the avatar's name-only tooltip. */
  [data-agent-avatar] {
    pointer-events: none;
  }

  &:hover,
  &:focus-visible,
  &[data-showing] {
    background: ${p => resourceTheme(p.theme).colors.bg1};
    color: ${p => resourceTheme(p.theme).colors.text};
  }

  &[data-unseen] > span {
    color: ${p => resourceTheme(p.theme).colors.text};
  }

  &[data-unseen] > span::before {
    content: '';
    position: absolute;
    z-index: 1;
    inset-block-start: -0.15rem;
    inset-inline-start: -0.15rem;
    width: 0.375rem;
    height: 0.375rem;
    border-radius: 50%;
    background: ${p => resourceTheme(p.theme).colors.main};
    box-shadow: 0 0 0 1.5px ${p => resourceTheme(p.theme).colors.bg};
  }

  svg {
    font-size: 0.8rem;
  }
`;

/* The gutter has a fixed 2.5rem slot. Put the count inside the speech bubble
 * so the avatar and even 99+ fit without moving the row number. */
const CommentBadge = styled.span`
  position: relative;
  width: 1.25rem;
  line-height: 0.9rem;
  text-align: center;
  font-size: 0.625rem;
  background: ${p => resourceTheme(p.theme).colors.textLight};
  color: ${p => resourceTheme(p.theme).colors.bg};
  border-radius: 0.2rem;

  &::after {
    content: '';
    position: absolute;
    top: 100%;
    left: 0.22rem;
    border-top: 0.2rem solid ${p => resourceTheme(p.theme).colors.textLight};
    border-right: 0.25rem solid transparent;
  }
`;
