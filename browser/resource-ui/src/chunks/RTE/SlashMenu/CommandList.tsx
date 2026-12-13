import { resourceTheme } from '../../../theme.js';
import { transparentize } from 'polished';
import {
  forwardRef,
  useState,
  useImperativeHandle,
  useId,
  useCallback,
} from 'react';
import { styled } from 'styled-components';
import { ScrollArea } from '@tomic/ui/components/ScrollArea';
import type { SuggestionItem } from '../types.js';
import { Column } from '@tomic/ui/components/Row';
import { Spinner } from '@tomic/resource-ui/components/Spinner';

export type CommandListRefType = {
  onKeyDown: (event: KeyboardEvent) => boolean;
};

export interface CommandListProps {
  items: SuggestionItem[];
  /** True while the suggestion's async `items()` is still pending. */
  loading?: boolean;
  ownerDocument?: Document;
  command: (item: SuggestionItem) => void;
}

const buildItemId = (compId: string, index: number) =>
  `command-list-${compId}-item-${index}`;

const scrollToSelectedItem = (
  ownerDocument: Document,
  compId: string,
  index: number,
) =>
  ownerDocument
    .getElementById(buildItemId(compId, index))
    ?.scrollIntoView({ block: 'nearest' });

export const CommandList = forwardRef<CommandListRefType, CommandListProps>(
  ({ items, loading = false, command, ownerDocument = document }, ref) => {
    const compId = useId();

    // The selection follows the item, not its position: results that arrive
    // later (search hits after people) must not move the highlight, or Enter
    // would pick something else than what is highlighted. When the item is
    // gone, the first one is selected.
    const [selectedId, setSelectedId] = useState<string>();
    const found = items.findIndex(item => item.id === selectedId);
    const selectedIndex = found === -1 ? 0 : found;
    const setSelectedIndex = useCallback(
      (index: number) => setSelectedId(items[index]?.id),
      [items],
    );

    const selectItem = useCallback(
      (index: number) => {
        const item = items[index];

        if (item) {
          command(item);
        }
      },
      [command, items],
    );

    useImperativeHandle(
      ref,
      () => ({
        onKeyDown: event => {
          if (event.key === 'ArrowUp') {
            const index = (selectedIndex + items.length - 1) % items.length;
            setSelectedIndex(index);

            scrollToSelectedItem(ownerDocument, compId, index);

            return true;
          }

          if (event.key === 'ArrowDown') {
            const index = (selectedIndex + 1) % items.length;
            setSelectedIndex(index);

            scrollToSelectedItem(ownerDocument, compId, index);

            return true;
          }

          if (event.key === 'Enter') {
            selectItem(selectedIndex);

            return true;
          }

          return false;
        },
      }),
      [
        selectedIndex,
        setSelectedIndex,
        items,
        compId,
        selectItem,
        ownerDocument,
      ],
    );

    return (
      <ScrollingList type='hover' data-testid='rte-command-list'>
        <ContainedColumn gap='0'>
          {loading && items.length === 0 && (
            <SearchingRow role='status' data-testid='rte-command-list-loading'>
              <Spinner size='1rem' inheritColor />
              <span>Searching...</span>
            </SearchingRow>
          )}
          {!loading && items.length === 0 && <div>No results found</div>}
          {items.map((item, index) => {
            const Icon = item.icon;

            return (
              <ListItemButton
                key={item.id}
                id={buildItemId(compId, index)}
                onClick={() => selectItem(index)}
                onMouseEnter={() => setSelectedIndex(index)}
                active={selectedIndex === index}
              >
                <Icon />
                <span>{item.title}</span>
              </ListItemButton>
            );
          })}
        </ContainedColumn>
      </ScrollingList>
    );
  },
);

CommandList.displayName = 'CommandList';

const ScrollingList = styled(ScrollArea)`
  background-color: ${p => resourceTheme(p.theme).colors.bg};
  border-radius: ${p => resourceTheme(p.theme).radius};
  box-shadow: ${p => resourceTheme(p.theme).boxShadowSoft};
  padding: 1rem;
  max-height: min(50dvh, 20rem);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  align-items: flex-start;
  @supports (backdrop-filter: blur(5px)) {
    background-color: ${p =>
      transparentize(0.15, resourceTheme(p.theme).colors.bg)};
    backdrop-filter: blur(5px);
  }
`;

const ListItemButton = styled.button<{ active: boolean }>`
  appearance: none;
  background: ${p =>
    p.active ? resourceTheme(p.theme).colors.main : 'transparent'};
  color: ${p =>
    p.active
      ? resourceTheme(p.theme).colors.bg
      : resourceTheme(p.theme).colors.text};
  border: none;
  display: flex;
  align-items: center;
  gap: 1ch;
  padding: 0.5rem;
  border-radius: ${p => resourceTheme(p.theme).radius};
  max-width: 60ch;
  overflow: hidden;

  & > svg {
    min-width: 1rem;
    flex-basis: 1rem;
  }

  & > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const ContainedColumn = styled(Column)``;

// Fades in after a short delay so a fast (or static) item list never flashes
// the loading row.
const SearchingRow = styled.div`
  display: flex;
  align-items: center;
  gap: 1ch;
  padding: 0.5rem;
  color: ${p => resourceTheme(p.theme).colors.textLight};
  opacity: 0;
  animation: searchingFadeIn 120ms ease-out 150ms forwards;

  @keyframes searchingFadeIn {
    to {
      opacity: 1;
    }
  }
`;
