import { useEffect, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { styled, StyleSheetManager } from 'styled-components';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LocaleProvider } from '@components/LocaleContext';
import { WINDOW_CONTROLS_WIDTH } from '../helpers/tauri';
import {
  historyStep,
  isReloadKey,
  isTitleBarPress,
} from '../helpers/windowTitleBar';

const appWindow = getCurrentWindow();

// Outside the component, where they would be extracted for translation.
const GLYPHS = {
  minimize: 'M0 5.5h10',
  maximize: 'M.5.5h9v9h-9z',
  restore: 'M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2',
  close: 'M.5.5l9 9M9.5.5l-9 9',
};

/**
 * Draws the window buttons in a React root of their own, so the window can be
 * closed while the app is still starting and after it crashed.
 */
export function mountWindowControls(): void {
  // The launcher runs the same page in a frameless window without buttons.
  if (appWindow.label !== 'main') return;

  createRoot(document.createElement('div')).render(
    <StyleSheetManager disableCSSOMInjection>
      <LocaleProvider>
        <WindowControls />
      </LocaleProvider>
    </StyleSheetManager>,
  );

  // Not Tauri's data-tauri-drag-region, which the macOS bar uses: that only
  // covers elements React has rendered, so not the boot splash, and not the
  // backdrop of a modal <dialog>, whose presses go to the dialog itself.
  // Capture, because dialogs and menus act on a press outside them.
  window.addEventListener(
    'mousedown',
    event => {
      const bar = document.querySelector('[data-window-controls]');

      if (!bar || !isTitleBarPress(event, bar.clientHeight)) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      void (event.detail === 2
        ? appWindow.toggleMaximize()
        : appWindow.startDragging());
    },
    true,
  );

  window.addEventListener('keydown', event => {
    if (isReloadKey(event)) {
      event.preventDefault();
      location.reload();

      return;
    }

    const step = historyStep(event);

    if (!step) return;

    event.preventDefault();
    history.go(step);
  });
}

/** The modal dialog on top, if any. Everything outside it is inert. */
function useTopModal(): Element | undefined {
  const [modals, setModals] = useState<Element[]>([]);

  useEffect(() => {
    const dialogs = document.getElementsByTagName('dialog');

    const update = () =>
      setModals(before => {
        const open = [...dialogs].filter(d => d.matches(':modal'));
        const kept = before.filter(d => open.includes(d as HTMLDialogElement));
        const added = open.filter(d => !before.includes(d));

        return added.length === 0 && kept.length === before.length
          ? before
          : [...kept, ...added];
      });

    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    update();

    return () => observer.disconnect();
  }, []);

  return modals.at(-1);
}

export function WindowControls(): JSX.Element {
  const [maximized, setMaximized] = useState(false);
  const topModal = useTopModal();

  useEffect(() => {
    let active = true;

    const check = async () => {
      const now = await appWindow.isMaximized();

      if (active) setMaximized(now);
    };

    void check();
    const listening = appWindow.onResized(() => void check());

    return () => {
      active = false;
      void listening.then(unlisten => unlisten());
    };
  }, []);

  return createPortal(
    // A popover, to stay above every overlay, and inside the top modal, to stay
    // usable while that one makes the rest of the page inert.
    <Bar
      popover='manual'
      ref={element => {
        if (element && !element.matches(':popover-open')) {
          element.showPopover();
        }
      }}
      data-window-controls
      // Keep the focus where it is, and don't let a dialog take this for a
      // click outside it.
      onMouseDown={event => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={event => event.stopPropagation()}
    >
      <ControlButton
        type='button'
        tabIndex={-1}
        aria-label='Minimize'
        onClick={() => void appWindow.minimize()}
      >
        <Glyph d={GLYPHS.minimize} />
      </ControlButton>
      <ControlButton
        type='button'
        tabIndex={-1}
        aria-label={maximized ? 'Restore' : 'Maximize'}
        onClick={() => void appWindow.toggleMaximize()}
      >
        <Glyph d={maximized ? GLYPHS.restore : GLYPHS.maximize} />
      </ControlButton>
      <CloseButton
        type='button'
        tabIndex={-1}
        aria-label='Close'
        onClick={() => void appWindow.close()}
      >
        <Glyph d={GLYPHS.close} />
      </CloseButton>
    </Bar>,
    topModal ?? document.body,
  );
}

const Glyph = ({ d }: { d: string }): JSX.Element => (
  <svg width='10' height='10' viewBox='0 0 10 10' aria-hidden>
    <path d={d} fill='none' stroke='currentColor' />
  </svg>
);

// Colours come from the page around it: the theme lives in the app's own root.
const Bar = styled.div`
  position: fixed;
  inset: 0 0 auto auto;
  width: ${WINDOW_CONTROLS_WIDTH}px;
  height: var(--breadcrumb-bar-height, 2.2rem);
  margin: 0;
  padding: 0;
  border: none;
  overflow: hidden;
  background: none;
  color: inherit;

  &:popover-open {
    display: flex;
  }

  body:has([data-dark-overlay]) & {
    color: white;
  }

  @media print {
    display: none !important;
  }
`;

const ControlButton = styled.button`
  flex: 1;
  display: grid;
  place-items: center;
  margin: 0;
  padding: 0;
  border: none;
  border-radius: 0;
  background: none;
  color: inherit;
  cursor: default;

  &:hover {
    background: color-mix(in srgb, currentColor 10%, transparent);
  }

  &:active {
    background: color-mix(in srgb, currentColor 16%, transparent);
  }
`;

const CloseButton = styled(ControlButton)`
  &:hover {
    background: #c42b1c;
    color: white;
  }

  &:active {
    background: #b3271a;
    color: white;
  }
`;
