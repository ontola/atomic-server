// @wc-ignore-file
import { useEffect, useRef, useState } from 'react';
import { useToasterStore } from 'react-hot-toast';
import { useStore } from '@tomic/react';
import {
  assignSaving,
  openReassignDialog,
} from '../components/Assign/assignDialogState';
import { TASK_DRIVE } from '../helpers/tasks/workflow';
import { ResourceContextMenu } from '../components/ResourceContextMenu';
import {
  consumeMenu,
  dialogOpen,
  isMenuItemTarget,
  menuConsumed,
  reportMenuState,
  watchIdle,
} from './menuOverlay';

const ITEM_GRACE_MS = 900;
/** Once the pick is saved, the message about a failure shows a moment later. */
const REASSIGN_GRACE_MS = 300;

interface EmbedMenuProps {
  subject: string;
  /** The app's id for this showing of the menu. */
  id: string;
  anchor: { x: number; y: number };
  /** Only the Reassign dialog of `subject`, a task, instead of its menu. */
  reassign?: boolean;
}

/**
 * Nothing but the resource's "more" menu, the same `ResourceContextMenu` as
 * the web navbar's, over the app's native screen: a transparent page. Tells
 * the app when the menu and the dialogs of its actions are gone (`closed`) or
 * an action went to a page (`page`).
 */
export function EmbedMenu({ subject, id, anchor, reassign }: EmbedMenuProps) {
  const store = useStore();
  // Why a task could not be reassigned: seen before the overlay goes.
  const failed = useRef(false);
  const { toasts } = useToasterStore();
  const active = useRef(false);
  const closed = useRef(false);
  const lastTapWasItem = useRef(false);
  // As it was when this opened: a later render finds the menu used.
  const [again] = useState(() => menuConsumed(id));

  useEffect(() => {
    failed.current = toasts.some(t => t.type === 'error' && t.visible);
  }, [toasts]);

  useEffect(() => {
    if (again) {
      // Back from an action's page: the menu was already used.
      closed.current = true;
      reportMenuState('closed');

      return;
    }

    const style = document.createElement('style');

    style.textContent =
      'html, body, #root { background: transparent !important; }';
    document.head.append(style);

    const onPointer = (e: Event) => {
      lastTapWasItem.current = isMenuItemTarget(e.target);
    };

    document.addEventListener('pointerdown', onPointer, true);

    // Strict mode runs this twice before the menu is really shown; only a
    // menu that stayed mounted counts as used.
    const mark = setTimeout(() => {
      consumeMenu(id);

      if (!reassign) return;

      const me = store.getAgent()?.subject;
      const drive = store.getResourceLoading(subject).get(TASK_DRIVE);

      if (me) {
        openReassignDialog(subject, me, drive as string | undefined);
      } else {
        closed.current = true;
        reportMenuState('closed');
      }
    }, 0);
    const stop = watchIdle({
      busy: () =>
        active.current ||
        dialogOpen() ||
        assignSaving() ||
        (!!reassign && failed.current),
      // Dismissed by a tap outside: gone at once. After an item: its dialog
      // may still be on its way.
      grace: () =>
        lastTapWasItem.current
          ? ITEM_GRACE_MS
          : reassign
            ? REASSIGN_GRACE_MS
            : 0,
      onBusy: () => reportMenuState('open'),
      onIdle: () => {
        closed.current = true;
        consumeMenu(id);
        reportMenuState('closed');
      },
    });

    return () => {
      clearTimeout(mark);
      stop();
      style.remove();
      document.removeEventListener('pointerdown', onPointer, true);

      // Unmounted for good while still in use: an action navigated away.
      if (menuConsumed(id) && !closed.current) reportMenuState('page');
    };
  }, [id, again, reassign, store, subject]);

  if (again || reassign) return null;

  return (
    <ResourceContextMenu
      subject={subject}
      isMainMenu
      anchorPoint={anchor}
      bindActive={isActive => {
        active.current = isActive;
      }}
    />
  );
}
