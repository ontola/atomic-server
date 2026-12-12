import { resourceTheme } from '@tomic/resource-ui/theme';
import { useContext, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaMessage, FaRegMessage } from 'react-icons/fa6';
import {
  unknownSubject,
  useMemberFromCollection,
  useResource,
  type Collection,
} from '@tomic/react';
import { useRightPanel } from '@tomic/resource-ui/context/RightPanelContext';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import { TablePageContext } from './tablePageContext.js';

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
    <RowCommentBubble subject={resource.subject} />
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

  return rowIsCommentable({ new: resource.new, subject: resource.subject }) ? (
    <RowCommentBubble subject={resource.subject} />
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

function RowCommentBubble({ subject }: { subject: string }): JSX.Element {
  const { count, hasUnseen } = useCommentCount(subject);
  const { activePanel, commentSubject, toggleCommentsFor } = useRightPanel();
  const isShowing = activePanel === 'comments' && commentSubject === subject;

  // A row with something to say keeps its bubble on screen; an empty one only
  // offers it while the row is hovered or focused (see `data-row-affordance`
  // in the grid's TableRow).
  const persistent = count > 0 || isShowing;
  const label =
    count === 0
      ? 'Comment on this row'
      : hasUnseen
        ? `Row comments (${count}), unread`
        : `Row comments (${count})`;

  return (
    <Bubble
      type='button'
      tabIndex={0}
      data-row-affordance
      data-persistent={persistent ? '' : undefined}
      data-unseen={hasUnseen ? '' : undefined}
      data-showing={isShowing ? '' : undefined}
      data-testid='row-comment-button'
      aria-expanded={isShowing}
      aria-label={label}
      title={label}
      onClick={() => toggleCommentsFor(subject)}
    >
      <span>
        {count > 0 ? <FaMessage /> : <FaRegMessage />}
        {count > 0 && (count > 99 ? '99+' : count)}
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
