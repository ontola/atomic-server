import { useEffect, useRef, type JSX } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { isRunningInTauri } from '../helpers/tauri';
import { useAppMenuItems } from '../actions/appMenuItems';
import { isItem } from '@tomic/resource-ui/components/Dropdown/index';

// The desktop launcher (Option/Alt+A from any app, `desktop/src/launcher.rs`)
// is a second window running this same app at `/app/launcher`. The shell tells
// it to start over by dispatching LAUNCHER_SHOW_EVENT, and hands what was
// picked to the main window as LAUNCHER_OPEN_EVENT (detail: an app path), or,
// for an app-menu item (New resource, Settings…), as LAUNCHER_RUN_EVENT
// (detail: the item's id): those run code of the main window.

export const LAUNCHER_SHOW_EVENT = 'atomic-launcher-show';
export const LAUNCHER_OPEN_EVENT = 'atomic-launcher-open';
export const LAUNCHER_RUN_EVENT = 'atomic-launcher-run';

export interface LauncherHandlers {
  /** Open an app path in the main window, then hide the launcher. */
  open: (path: string) => void;
  /** Run an app-menu item (by id) in the main window, then hide the launcher. */
  run: (itemId: string) => void;
  /** Hide the launcher. */
  close: () => void;
}

/** In a plain browser the "launcher" is just a page: open in place. */
export const launcherHandlers: LauncherHandlers = {
  open: path => {
    if (!isRunningInTauri()) {
      window.location.assign(path);

      return;
    }

    void invoke('launcher_open', { path });
  },
  run: itemId => {
    if (!isRunningInTauri()) {
      // No main window to run it in: open the app, where the item is found
      // in the same palette.
      window.location.assign('/app');

      return;
    }

    void invoke('launcher_run', { itemId });
  },
  close: () => {
    if (isRunningInTauri()) {
      void invoke('launcher_hide');
    }
  },
};

/** Main window: navigates where the launcher sent it. */
export function LauncherOpenListener(): JSX.Element | null {
  const navigate = useNavigateWithTransition();

  useEffect(() => {
    const handle = (event: Event) => {
      const path = (event as CustomEvent).detail;

      // Only in-app paths: this event is dispatched by the shell, but a path is
      // still a navigation target.
      if (typeof path === 'string' && path.startsWith('/app')) {
        navigate(path);
      }
    };

    window.addEventListener(LAUNCHER_OPEN_EVENT, handle);

    return () => window.removeEventListener(LAUNCHER_OPEN_EVENT, handle);
  }, [navigate]);

  return null;
}

/** Main window: runs the app-menu item the launcher picked, by id. */
export function LauncherRunListener(): JSX.Element | null {
  const { create, find } = useAppMenuItems();
  const itemsRef = useRef([...create, ...find]);
  itemsRef.current = [...create, ...find];

  useEffect(() => {
    const handle = (event: Event) => {
      const id = (event as CustomEvent).detail;
      const item = itemsRef.current.find(
        candidate => isItem(candidate) && candidate.id === id,
      );

      if (item && isItem(item)) {
        item.onClick();
      }
    };

    window.addEventListener(LAUNCHER_RUN_EVENT, handle);

    return () => window.removeEventListener(LAUNCHER_RUN_EVENT, handle);
  }, []);

  return null;
}
