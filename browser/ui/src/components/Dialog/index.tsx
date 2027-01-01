import { uiTheme } from '../../theme.js';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useHotkeys } from 'react-hotkeys-hook';
import { FaXmark } from 'react-icons/fa6';
import { styled, keyframes } from 'styled-components';
import * as CSS from 'csstype';
import { IconButton } from '../IconButton/IconButton.js';
import { DropdownContainer } from '../Dropdown/DropdownContainer.js';
import { PopoverContainer } from '../Popover.js';
import { Slot } from '../Slot.js';
import {
  DialogTreeContextProvider,
  useDialogTreeContext,
} from './dialogContext.js';
import { useDialog } from './useDialog.js';
import { useControlLock } from '../../hooks/useControlLock.js';
import { useDialogGlobalContext } from './DialogGlobalContextProvider.js';
import { DIALOG_CONTENT_CONTAINER } from '../../helpers/containers.js';
import { CurrentBackgroundColor } from '../../globalCssVars.js';
import { timeoutEffect } from '../../helpers/timeoutEffect.js';

export interface InternalDialogProps {
  show: boolean;
  'aria-busy'?: React.AriaAttributes['aria-busy'];
  feedback?: React.ReactNode;
  /** Avoid offering another feedback dialog inside feedback itself. */
  hideOnboardingFeedback?: boolean;
  onClose: (success: boolean) => void;
  onClosed: () => void;
  /** Skip the exit animation (e.g. after a successful form save). */
  instantClose?: boolean;
  disableLightDismiss?: boolean;
  width?: CSS.Property.Width;
  /** Id of the element that names the dialog, usually its title's heading. */
  labelledBy?: string;
}

export enum DialogSlot {
  Title = 'title',
  Content = 'content',
  Actions = 'actions',
}

export const DIALOG_MEDIA_BREAK_POINT = '640px';
export const VAR_DIALOG_INNER_WIDTH = '--dialog-inner-width';

/** A phone, or any screen this short (a phone on its side, a keyboard). */
export const COMPACT_DIALOG = `(max-width: ${DIALOG_MEDIA_BREAK_POINT}), (max-height: 500px)`;

const ANIM_MS = 80;
const ANIM_SPEED = `${ANIM_MS}ms`;

type DialogSlotComponent = React.FC<
  React.PropsWithChildren<React.HTMLAttributes<HTMLDivElement>>
>;

/**
 * Component to build a dialog. The content of this component are rendered in a
 * portal outside of the main tree. The children are rendered in slots. You can
 * use the following components or provide your own by using the {@link Slot}
 * component: {@link Dialog.Title}, {@link Dialog.Content}, {@link Dialog.Actions}
 *
 * Example:
 *
 * ```jsx
 * import { Dialog } from '@components/Dialog';
 * import { useDialog } from '@components/Dialog/useDialog';
 * ...
 * const { props, show, close } = useDialog();
 * return (
 * <button onClick={show}>Open</button>
 * <Dialog {...props}>
 *    <Dialog.Title>Title</Dialog.Title>
 *    ...
 *  </Dialog>
 *  );
 * ```
 */
export function Dialog(props: React.PropsWithChildren<InternalDialogProps>) {
  const { portal } = useDialogGlobalContext(false);

  if (!portal.current) {
    return null;
  }

  return createPortal(
    <DialogTreeContextProvider>
      <InnerDialog {...props} />
    </DialogTreeContextProvider>,
    portal.current,
  );
}

const InnerDialog: React.FC<React.PropsWithChildren<InternalDialogProps>> = ({
  children,
  show,
  hideOnboardingFeedback = false,
  feedback,
  width,
  instantClose = false,
  disableLightDismiss = false,
  labelledBy,
  'aria-busy': ariaBusy,
  onClose,
  onClosed,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const innerDialogRef = useRef<HTMLDivElement>(null);
  const { hasOpenInnerPopup } = useDialogTreeContext();
  const { isTopLevel, isTopLevelNow } = useDialogGlobalContext(show);

  useControlLock(show);

  const cancelDialog = useCallback(() => {
    onClose(false);
  }, [onClose]);

  const handleOutSideClick = useCallback<
    React.MouseEventHandler<HTMLDialogElement>
  >(
    e => {
      if (disableLightDismiss) {
        return;
      }

      if (!isTopLevelNow()) {
        // Don't react to closing events if the dialog is not on top.

        return;
      }

      if (
        !innerDialogRef.current?.contains(e.target as HTMLElement) &&
        innerDialogRef.current !== e.target
      ) {
        cancelDialog();
      }
    },
    [cancelDialog, isTopLevelNow, disableLightDismiss],
  );

  // Prevent native dialog cancel event when disableLightDismiss is true
  // This must be set up before the dialog is shown
  // Only needed for safary right now because it doesn't support the closedby attribute.
  // https://caniuse.com/wf-dialog-closedby
  useEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog) {
      return;
    }

    const handleCancel = (e: Event) => {
      // Closing the file chooser of an `<input type="file">` in here also
      // sends a `cancel`, which bubbles. That is not about the dialog.
      if (e.target !== dialog) {
        return;
      }

      if (disableLightDismiss) {
        e.preventDefault();
        e.stopPropagation();
      } else {
        // Left alone, the browser closes the dialog itself, and then
        // `onClosed` never runs: `inert` stays on <body>, focus is not
        // restored, and `bindShow` keeps saying "open", so the dialog can't be
        // shown again. That happened when Escape came right after a stacked
        // dialog closed, before this one knew it was top level again and the
        // hotkey below was enabled. The browser only sends `cancel` to the
        // topmost modal, so close through React here. Calling it after the
        // hotkey already did is harmless.
        e.preventDefault();

        if (!hasOpenInnerPopup) {
          cancelDialog();
        }
      }
    };

    // Use capture phase to ensure we get the event first
    dialog.addEventListener('cancel', handleCancel, true);

    return () => {
      dialog.removeEventListener('cancel', handleCancel, true);
    };
  }, [disableLightDismiss, hasOpenInnerPopup, cancelDialog]);

  // Close the dialog when the escape key is pressed
  useHotkeys(
    'esc',
    () => {
      // `enabled` is a snapshot of the last render, and a dialog stacked on
      // top of this one may have opened since without React having re-rendered
      // this one yet. The browser meanwhile sends its `cancel` to the dialog
      // that really is on top, so answering the keydown here as well closes two
      // dialogs on one Escape. Ask the live stack instead.
      if (!isTopLevelNow()) {
        return;
      }

      if (!disableLightDismiss) {
        cancelDialog();
      }
    },
    {
      enabled: show && !hasOpenInnerPopup && isTopLevel,
    },
  );

  const finishClose = useCallback(() => {
    dialogRef.current?.close();
    dialogRef.current?.removeAttribute('data-closing');
    onClosed();
  }, [onClosed]);

  // When closing the `data-closing` attribute must be set before rendering so the animation has started when the regular useEffect is called.
  useLayoutEffect(() => {
    if (!show && dialogRef.current && dialogRef.current.hasAttribute('open')) {
      if (instantClose) {
        finishClose();

        return;
      }

      dialogRef.current.setAttribute('data-closing', 'true');
    }
  }, [show, instantClose, finishClose]);

  useEffect(() => {
    if (!dialogRef.current) {
      return;
    }

    if (show) {
      if (!dialogRef.current.hasAttribute('open')) {
        dialogRef.current.showModal();
      }

      const autoFocusElement = dialogRef.current.querySelector<HTMLElement>(
        '[data-dialog-autofocus]',
      );
      autoFocusElement?.focus();
    }

    if (dialogRef.current.hasAttribute('data-closing')) {
      // TODO: Use getAnimations() api to wait for the animations to complete instead of a timeout.
      return timeoutEffect(() => {
        finishClose();
      }, ANIM_MS);
    }
  }, [show, finishClose]);

  return (
    <StyledDialog
      ref={dialogRef}
      onMouseDown={handleOutSideClick}
      $width={width}
      data-top-level={isTopLevel}
      closedby={disableLightDismiss ? 'none' : 'closerequest'}
      aria-labelledby={labelledBy}
      aria-busy={ariaBusy}
    >
      <StyledInnerDialog ref={innerDialogRef}>
        <PopoverContainer>
          <DropdownContainer>
            {!disableLightDismiss && (
              <CloseButtonSlot slot='close'>
                <IconButton
                  type='button'
                  title='close'
                  edgeAlign='end'
                  onClick={cancelDialog}
                >
                  <FaXmark aria-hidden />
                </IconButton>
              </CloseButtonSlot>
            )}
            {children}
            {show && feedback && !hideOnboardingFeedback && (
              <DialogFeedback>{feedback}</DialogFeedback>
            )}
          </DropdownContainer>
        </PopoverContainer>
      </StyledInnerDialog>
    </StyledDialog>
  );
};

export const DialogTitle: DialogSlotComponent = ({ children, ...props }) => (
  <TitleSlot slot={DialogSlot.Title} as='header' {...props}>
    {children}
  </TitleSlot>
);

/**
 * Dialog section that is scrollable. Put your main content here.
 */
export const DialogContent: DialogSlotComponent = ({ children, ...props }) => (
  <DialogContentSlot slot={DialogSlot.Content} as='main' {...props}>
    {children}
  </DialogContentSlot>
);

/**
 * Bottom part of the Dialog that is always visible. Place your buttons here.
 * Should be no larger than 4rem
 */
export const DialogActions: DialogSlotComponent = ({ children, ...props }) => (
  <DialogActionsSlot slot={DialogSlot.Actions} as='footer' {...props}>
    {children}
  </DialogActionsSlot>
);

Dialog.Title = DialogTitle;
Dialog.Content = DialogContent;
Dialog.Actions = DialogActions;

// Keep feedback in layout: transformed dialogs establish a containing block
// for fixed descendants, which otherwise overlap the primary footer action.
const DialogFeedback = styled.div`
  grid-column: 1 / -1;
  justify-self: end;
`;

const CloseButtonSlot = styled(Slot)`
  /* At the first line of a title that wraps. */
  align-self: start;

  @media ${COMPACT_DIALOG} {
    margin-block-start: -0.3rem;
  }
`;

const DialogContentSlot = styled(Slot)`
  overflow-x: clip;
  overflow-y: auto;
  /* The main section should leave room for the footer */
  max-height: calc(80vh - 8rem);
  padding-bottom: ${p => uiTheme(p.theme).size()};

  /* Without a footer the dialog's own padding is enough. */
  &:not(:has(~ footer)) {
    padding-bottom: 0.25rem;
  }

  // Position the scrollbar against the side of the dialog without any spacing inbetween.
  // This also fixes ugly horizontal shadow cutoff.
  margin-inline: calc(-1 * var(--dialog-padding));
  padding-inline: var(--dialog-padding);

  container: ${DIALOG_CONTENT_CONTAINER} / inline-size;
  scrollbar-gutter: stable;

  @media ${COMPACT_DIALOG} {
    /* All the height the title and the footer leave, not a fixed share. */
    max-height: 100%;
    padding-bottom: 0.25rem;
  }
`;

const DialogActionsSlot = styled(Slot)`
  /* Not a named area: that would keep its gap in a dialog without a footer. */
  grid-area: 3 / 1 / auto / -1;
  display: flex;
  gap: ${p => uiTheme(p.theme).size()};
  align-items: center;
  justify-content: flex-end;
  border-top: 1px solid ${props => uiTheme(props.theme).colors.bg2};
  padding-top: 1rem;

  @media ${COMPACT_DIALOG} {
    padding-top: 0.75rem;
  }
`;

const StyledInnerDialog = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  /* Title row auto height; main grows and scrolls; footer implicit */
  grid-template-rows: auto minmax(0, 1fr);
  /* The same as between buttons in the title. */
  column-gap: 0.25rem;
  row-gap: ${p => uiTheme(p.theme).size()};
  grid-template-areas: 'title close' 'content content';
  max-block-size: calc(var(--dialog-max-height) - 2 * var(--dialog-padding));
  /* Extra breathing room so the header matches side padding visually */
  padding-block-start: ${p => uiTheme(p.theme).size(2)};

  @media ${COMPACT_DIALOG} {
    row-gap: 0.75rem;
    padding-block-start: 0;
  }
`;

const fadeInForground = keyframes`
  from {
    opacity: 0;
    transform: translateY(5rem);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
`;

const fadeInBackground = keyframes`
  from {
    background-color: rgba(0, 0, 0, 0);
    backdrop-filter: blur(0px);
  }
  to {
    background-color: rgba(0, 0, 0, 0.383);
    backdrop-filter: blur(5px);
  }
`;

const StyledDialog = styled.dialog<{ $width?: CSS.Property.Width }>`
  ${CurrentBackgroundColor.define(p => uiTheme(p.theme).colors.bg)}
  --dialog-width: min(90vw, ${p => p.$width ?? '60ch'});
  --dialog-padding: ${p => uiTheme(p.theme).size()};
  /* Room kept free around the dialog, top and bottom together. */
  --dialog-gap: 0px;
  /* What covers the page: the system bars and the on-screen keyboard, which
     in a web view lies over the page instead of resizing it (see
     useKeyboardInset). The dialog is centred in, and never taller than, what
     is left. The Flutter app sets --safe-area-top where its page lies under
     the status bar. */
  --dialog-covered-top: var(--safe-area-top, env(safe-area-inset-top, 0px));
  --dialog-covered-bottom: max(
    env(safe-area-inset-bottom, 0px),
    var(--keyboard-inset, 0px)
  );
  --dialog-max-height: calc(
    min(
        100dvh - var(--dialog-covered-bottom),
        var(--visible-viewport-height, 100dvh)
      ) - var(--dialog-covered-top) - var(--dialog-gap)
  );

  ${VAR_DIALOG_INNER_WIDTH}: calc(
    var(--dialog-width) - 2 * var(--dialog-padding)
  );

  @media ${COMPACT_DIALOG} {
    --dialog-width: min(100vw - 1rem, ${p => p.$width ?? '60ch'});
    --dialog-padding: 0.75rem;
    --dialog-gap: 1rem;
  }

  box-sizing: border-box;
  inset: var(--dialog-covered-top) 0 var(--dialog-covered-bottom);
  position: fixed;
  z-index: ${p => uiTheme(p.theme).zIndex.dialog};
  padding: var(--dialog-padding);
  color: ${props => uiTheme(props.theme).colors.text};
  background-color: ${CurrentBackgroundColor.var()};
  border-radius: ${props => uiTheme(props.theme).radius};
  border: solid 1px ${props => uiTheme(props.theme).colors.bg2};
  inline-size: var(--dialog-width);
  max-block-size: var(--dialog-max-height);
  height: fit-content;
  overflow: visible;
  box-shadow: ${p => uiTheme(p.theme).boxShadowSoft};

  // Animation props
  opacity: 0;
  transform: translateY(5rem);
  // Use a transition when animating out (for some reason keyframe animations don't work on outgoing dialog).
  transition:
    opacity ${ANIM_SPEED} ease-in-out,
    transform ${ANIM_SPEED} ease-in-out;

  &::backdrop {
    background-color: rgba(0, 0, 0, 0);
    backdrop-filter: blur(0px) grayscale(0%);
    transition:
      background-color ${ANIM_SPEED} ease-out,
      backdrop-filter ${ANIM_SPEED} ease-out;
    // Make sure the browser paints the backdrop on another layer so the animation is less expensive.
    will-change: background-color, backdrop-filter;
  }

  &[open] {
    opacity: 1;
    transform: translateY(0);
    // Use a keyframe animation when animating in (transitions don't work on incomming dialog for some reason).
    animation: ${fadeInForground} ${ANIM_SPEED} ease-in-out;
  }

  &[data-closing='true'] {
    opacity: 0;
    transform: translateY(5rem);
  }

  &[open]::backdrop {
    background-color: rgba(0, 0, 0, 0.383);
    backdrop-filter: blur(5px) grayscale(90%);
    animation: ${fadeInBackground} ${ANIM_SPEED} ease-out;
  }

  &[data-closing='true']::backdrop {
    background-color: rgba(0, 0, 0, 0);
    backdrop-filter: blur(0px) grayscale(0%);
  }

  @media (max-width: ${DIALOG_MEDIA_BREAK_POINT}) {
    max-inline-size: 100%;
  }
`;

export { useDialog };

const TitleSlot = styled(Slot)`
  min-width: 0;
  align-self: center;

  & :is(h1, h2, h3, h4, h5, h6) {
    margin: 0;
    line-height: 1.25;
  }

  @media ${COMPACT_DIALOG} {
    /* A very long title scrolls, so it leaves room for the content. */
    max-block-size: calc(var(--dialog-max-height) * 0.5);
    overflow-y: auto;

    /* The textarea is a title being edited. */
    & :is(h1, h2, h3, h4, h5, h6, textarea) {
      font-size: 1.1rem;
      line-height: 1.25;
    }
  }
`;
