import {
  useCallback,
  useEffect,
  useSyncExternalStore,
  type JSX,
  type PropsWithChildren,
} from 'react';
import { createPortal } from 'react-dom';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';

/**
 * A place in the top bar for the main buttons of the open page, for a page
 * that has the whole area below the bar for itself.
 */
let slot: HTMLElement | null = null;
let users = 0;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(listener => listener());

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

/** Whether the open page has buttons of its own in the bar. */
export const useHasPageActions = (): boolean =>
  useSyncExternalStore(subscribe, () => users > 0);

export function PageActionsSlot(): JSX.Element {
  const ref = useCallback((element: HTMLElement | null) => {
    slot = element;
    changed();
  }, []);

  return <Actions ref={ref} />;
}

/** Shows its children in the top bar, or in a bar here where there is none. */
export function PageActions({ children }: PropsWithChildren): JSX.Element {
  const target = useSyncExternalStore(subscribe, () => slot);

  useEffect(() => {
    users += 1;
    changed();

    return () => {
      users -= 1;
      changed();
    };
  }, []);

  return target ? (
    <>{createPortal(children, target)}</>
  ) : (
    <OwnBar>{children}</OwnBar>
  );
}

const Actions = styled.span`
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 0.5rem;

  &:empty {
    display: none;
  }
`;

const OwnBar = styled(Actions)`
  justify-content: flex-end;
  padding: 0.25rem 0.5rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
`;

/** A button that fits in the bar. */
export const PageActionButton = styled(Button)`
  min-height: 1.75rem;
  padding: 0 0.75rem;
  border-radius: 6px;
  font-size: 0.875rem;
  white-space: nowrap;

  @media (pointer: coarse) {
    min-height: 2rem;
  }
`;
