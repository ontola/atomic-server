import { useSyncExternalStore, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import {
  currentDeleteQuestion,
  subscribeDeleteQuestion,
  type DeleteQuestion,
  type DeleteQuestionItem,
} from './deleteQuestionState';

/**
 * Shows what the assistant wants to delete and waits for the person. Mounted
 * once in the app chrome, see `askToDelete`.
 */
export function DeleteQuestionHost(): JSX.Element | null {
  const asked = useSyncExternalStore(
    subscribeDeleteQuestion,
    currentDeleteQuestion,
  );

  if (!asked) return null;

  const { question, answer } = asked;
  const { count, items, forGood } = question;
  const rest = count - items.length;

  return (
    <ConfirmationDialog
      show
      key={asked.id}
      title={titleOf(question)}
      confirmLabel={forGood === count ? 'Delete permanently' : 'Move to Trash'}
      theme={ConfirmationDialogTheme.Alert}
      onConfirm={() => answer('yes')}
      onCancel={() => answer('no')}
    >
      <div data-testid='delete-question'>
        <p>The assistant wants to delete this:</p>
        <Names>
          {items.map(item => (
            <li key={item.subject}>
              <Name>{item.title}</Name>
              {item.inside > 0 && <Inside {...item} />}
            </li>
          ))}
          {rest > 0 && <li>and {rest} more</li>}
        </Names>
        {forGood === 0 ? (
          <p>You can restore it from the Trash later.</p>
        ) : forGood === count ? (
          <p>This cannot be undone.</p>
        ) : (
          <p>
            {forGood} of these are in the Trash already and will be gone for
            good.
          </p>
        )}
      </div>
    </ConfirmationDialog>
  );
}

function titleOf({ count, items, forGood }: DeleteQuestion): string {
  if (count === 1)
    return forGood
      ? `Delete "${items[0].title}" permanently?`
      : `Move "${items[0].title}" to the Trash?`;

  return forGood === count
    ? `Delete ${count} items permanently?`
    : `Move ${count} items to the Trash?`;
}

/** In markup: texts that start with a lowercase letter or a digit are only
 *  translated there. */
function Inside({ inside, more, rows }: DeleteQuestionItem): JSX.Element {
  if (more) return <Aside>more than {inside} items in it</Aside>;
  if (rows)
    return inside === 1 ? (
      <Aside>1 row in it</Aside>
    ) : (
      <Aside>{inside} rows in it</Aside>
    );

  return inside === 1 ? (
    <Aside>1 item in it</Aside>
  ) : (
    <Aside>{inside} items in it</Aside>
  );
}

const Names = styled.ul`
  margin: 0;
`;

const Name = styled.strong`
  overflow-wrap: anywhere;
`;

const Aside = styled.span`
  color: ${p => p.theme.colors.textLight};
  margin-inline-start: 1ch;
`;
