import { uiTheme } from '../theme.js';
import {
  createContext,
  FC,
  PropsWithChildren,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
  type JSX,
} from 'react';
import * as RadixPopover from '@radix-ui/react-popover';
import { styled } from 'styled-components';
import { useDialogTreeInfo } from './Dialog/dialogContext.js';
import { useControlLock } from '../hooks/useControlLock.js';
import { floatingSurface, floatingSurfaceAppear } from './floatingSurface.js';

export {
  Anchor as PopoverAnchor,
  Trigger as PopoverTrigger,
} from '@radix-ui/react-popover';

export interface PopoverProps {
  'aria-label'?: string;
  Trigger: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange: (open: boolean) => void;
  className?: string;
  noArrow?: boolean;
  noLock?: boolean;
  modal?: boolean;
  side?: 'top' | 'bottom' | 'left' | 'right';
  onOpenAutoFocus?: RadixPopover.PopoverContentProps['onOpenAutoFocus'];
  onCloseAutoFocus?: RadixPopover.PopoverContentProps['onCloseAutoFocus'];
  onInteractOutside?: RadixPopover.PopoverContentProps['onInteractOutside'];
  onEscapeKeyDown?: RadixPopover.PopoverContentProps['onEscapeKeyDown'];
  updatePositionStrategy?: 'optimized' | 'always';
}

export function Popover({
  'aria-label': label,
  children,
  className,
  open,
  defaultOpen,
  noArrow,
  noLock,
  modal,
  onOpenChange,
  Trigger,
  side = 'bottom',
  onOpenAutoFocus,
  onCloseAutoFocus,
  onInteractOutside,
  onEscapeKeyDown,
  updatePositionStrategy = 'optimized',
}: PropsWithChildren<PopoverProps>): JSX.Element {
  const { setHasOpenInnerPopup } = useDialogTreeInfo();
  const container = usePopoverContainer();

  useControlLock(!noLock && !!open);

  const handleOpenChange = useCallback(
    (changedToOpen: boolean) => {
      setHasOpenInnerPopup(changedToOpen);
      onOpenChange(changedToOpen);
    },
    [onOpenChange, setHasOpenInnerPopup],
  );

  useEffect(() => {
    setHasOpenInnerPopup(!!open);
  }, [open, setHasOpenInnerPopup]);

  return (
    <RadixPopover.Root
      modal={modal}
      open={open}
      onOpenChange={handleOpenChange}
      defaultOpen={defaultOpen}
    >
      {Trigger}
      <RadixPopover.Portal container={container}>
        <Content
          aria-label={label}
          onInteractOutside={onInteractOutside}
          // Radix dismisses the top layer during capture. Keep that same
          // Escape from reaching a parent dialog's document hotkey. A
          // popover that handles Escape itself does so here, as document
          // listeners no longer see it. One that prevents the default leaves
          // the key to what has focus, such as an open menu.
          onEscapeKeyDown={event => {
            onEscapeKeyDown?.(event);
            if (!event.defaultPrevented) event.stopPropagation();
          }}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          collisionPadding={10}
          sticky='always'
          className={className}
          side={side}
          updatePositionStrategy={updatePositionStrategy}
        >
          {children}
          {!noArrow && <Arrow />}
        </Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}

const Content = styled(RadixPopover.Content)`
  --popover-close-offset: ${p => uiTheme(p.theme).size()};
  --popover-close-size: 25px;
  --popover-close-safe-area: calc(
    var(--popover-close-size) + (var(--popover-close-offset) * 2) -
      ${p => uiTheme(p.theme).size()}
  );
  ${floatingSurface}
  z-index: 10000000;
  transform-origin: var(--radix-popover-content-transform-origin);
  animation: ${floatingSurfaceAppear}
    ${p => uiTheme(p.theme).animation.duration} ease-in-out;

  &[data-state='closed'] {
    animation: ${floatingSurfaceAppear}
      ${p => uiTheme(p.theme).animation.duration} ease-in-out reverse;
  }
`;

const Arrow = styled(RadixPopover.Arrow)`
  fill: ${p => uiTheme(p.theme).colors.bg2};
`;

const PopoverContainerContext = createContext<HTMLDivElement | null>(null);

export const usePopoverContainer = () => {
  return useContext(PopoverContainerContext);
};

export const PopoverContainer: FC<PropsWithChildren> = ({ children }) => {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  return (
    <ContainerDiv ref={setContainer}>
      <PopoverContainerContext value={container}>
        {children}
      </PopoverContainerContext>
    </ContainerDiv>
  );
};

const ContainerDiv = styled.div`
  display: contents;
`;
