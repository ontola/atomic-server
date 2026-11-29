import { useEffect, type JSX } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { isRunningInTauri } from '../helpers/tauri';

// The desktop launcher (Option/Alt+K from any app, `desktop/src/launcher.rs`)
// is a second window running this same app at `/app/launcher`. The shell tells
// it to start over by dispatching LAUNCHER_SHOW_EVENT, and hands what was
// picked to the main window as LAUNCHER_OPEN_EVENT (detail: an app path).

export const LAUNCHER_SHOW_EVENT = 'atomic-launcher-show';
export const LAUNCHER_OPEN_EVENT = 'atomic-launcher-open';

export interface LauncherHandlers {
  /** Open an app path in the main window, then hide the launcher. */
  open: (path: string) => void;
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
