import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  FaChevronDown,
  FaChevronUp,
  FaMagnifyingGlass,
  FaXmark,
} from 'react-icons/fa6';
import { styled } from 'styled-components';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { focusItem, useFocusedItem } from '../helpers/focusedItem';
import { textFilter } from '../helpers/textFilter';

export interface FindRow {
  id: string;
  /** A streamed message can keep its local id after it is saved. */
  savedId?: string;
  text: string;
}

/** Search only text the current viewer can read. A row is one hit, even
 * when the query occurs more than once in it. */
export function useChatFind(
  scope: string | undefined,
  rows: readonly FindRow[],
) {
  const [session, setSession] = useState<{
    scope: string;
    query: string;
    selected?: string;
  }>();
  const focused = useFocusedItem();
  const open = !!scope && session?.scope === scope;
  const query = open ? session.query : '';
  const search = textFilter(query);
  const matches = search.term
    ? rows.filter(row => search.matchesText(row.text))
    : [];
  const selected = matches.findIndex(row => row.id === session?.selected);
  const index = selected < 0 ? 0 : selected;
  const direct =
    scope && !open && focused
      ? rows.find(row => row.id === focused || row.savedId === focused)?.id
      : undefined;

  useEffect(() => {
    if (!direct) return;
    const timer = setTimeout(() => focusItem(undefined), 3000);

    return () => clearTimeout(timer);
  }, [direct]);

  const change = (value: string) => {
    if (direct) focusItem(undefined);
    if (scope) setSession({ scope, query: value });
  };

  const step = (delta: number) => {
    if (!open || !matches.length) return;
    const next = (index + delta + matches.length) % matches.length;
    setSession({ scope, query, selected: matches[next].id });
  };

  return {
    scope,
    open,
    query,
    index,
    count: matches.length,
    activeId: matches[index]?.id ?? direct,
    change,
    step,
    close: () => setSession(undefined),
  };
}

export function ChatFind({ find }: { find: ReturnType<typeof useChatFind> }) {
  const input = useRef<HTMLInputElement>(null);
  const { scope } = find;
  const onShortcut = useEffectEvent(() => {
    if (input.current) input.current.select();
    else find.change('');
  });

  useEffect(() => {
    if (!scope) return;

    const open = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'f'
      )
        return;

      event.preventDefault();
      onShortcut();
    };

    window.addEventListener('keydown', open);

    return () => window.removeEventListener('keydown', open);
  }, [scope]);

  if (!scope) return null;

  if (!find.open) {
    return (
      <IconButton
        type='button'
        title='Find in conversation'
        color='textLight'
        onClick={() => find.change('')}
      >
        <FaMagnifyingGlass />
      </IconButton>
    );
  }

  return (
    <Bar
      role='search'
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          find.close();
        }
      }}
    >
      <FaMagnifyingGlass aria-hidden />
      <input
        ref={input}
        autoFocus
        autoComplete='off'
        spellCheck={false}
        type='text'
        aria-label='Find in conversation'
        placeholder='Find in conversation'
        data-testid='chat-find-input'
        value={find.query}
        onChange={event => find.change(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            find.step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <Count role='status' data-testid='chat-find-count'>
        {find.query.trim() &&
          (find.count ? `${find.index + 1} / ${find.count}` : 'No matches')}
      </Count>
      <IconButton
        title='Previous match'
        type='button'
        disabled={!find.count}
        onClick={() => find.step(-1)}
      >
        <FaChevronUp />
      </IconButton>
      <IconButton
        title='Next match'
        type='button'
        disabled={!find.count}
        onClick={() => find.step(1)}
      >
        <FaChevronDown />
      </IconButton>
      <IconButton title='Close search' type='button' onClick={find.close}>
        <FaXmark />
      </IconButton>
    </Bar>
  );
}

const Bar = styled.div`
  display: inline-flex;
  align-items: center;
  min-width: 0;
  gap: 0.2rem;
  padding: 0.1rem 0.25rem 0.1rem 0.65rem;
  color: ${p => p.theme.colors.textLight};
  background: ${p => p.theme.colors.bg};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  max-width: 100%;
  box-sizing: border-box;
  font-size: 0.875rem;

  &:focus-within {
    border-color: ${p => p.theme.colors.main};
  }

  input {
    flex: 1;
    min-width: 0;
    width: 12rem;
    border: 0;
    outline: none;
    color: ${p => p.theme.colors.text};
    background: transparent;
    font: inherit;
  }
`;

const Count = styled.span`
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`;
