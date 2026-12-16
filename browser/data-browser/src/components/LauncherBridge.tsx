import { focusItem } from '../helpers/focusedItem';
import { useEffect, type JSX } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { isRunningInTauri } from '../helpers/tauri';
import { usePaletteItems } from '../actions/usePaletteItems';
import { useTaskFromSearch } from '../actions/useTaskFromSearch';
import { useStore } from '@tomic/react';
import { get } from 'idb-keyval';
import { AGENT_FALLBACK_KEY, AGENT_IDB_KEY } from '../helpers/agentStorage';
import { serverURLStorage } from '../helpers/serverURLStorage';

// The desktop launcher (Option/Alt+A from any app, `desktop/src/launcher.rs`)
// is a second window running this same app at `/app/launcher`. The shell tells
// it to start over by dispatching LAUNCHER_SHOW_EVENT, and hands what was
// picked to the main window as LAUNCHER_OPEN_EVENT (detail: an app path), or,
// for an app-menu item (New resource, Settings…), as LAUNCHER_RUN_EVENT
// (detail: the item's id): those run code of the main window.

export const LAUNCHER_SHOW_EVENT = 'atomic-launcher-show';
export const LAUNCHER_OPEN_EVENT = 'atomic-launcher-open';
export const LAUNCHER_RUN_EVENT = 'atomic-launcher-run';
// The shell forwards a single string. Everything after this prefix is the
// literal title, including quotes and colons. Plain app-new-task stays blank.
export const TASK_FROM_SEARCH = 'app-new-task:';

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
        const url = new URL(path, window.location.origin);
        const message = url.searchParams.get('chatMessage');

        if (message) {
          focusItem(message);
          url.searchParams.delete('chatMessage');
        }

        navigate(message ? url.pathname + url.search + url.hash : path);
      }
    };

    window.addEventListener(LAUNCHER_OPEN_EVENT, handle);

    return () => window.removeEventListener(LAUNCHER_OPEN_EVENT, handle);
  }, [navigate]);

  return null;
}

/** Main window: runs the app-menu item the launcher picked, by id. */
export function LauncherRunListener(): JSX.Element | null {
  const items = usePaletteItems();
  const createTask = useTaskFromSearch();

  useEffect(() => {
    const handle = (event: Event) => {
      const id = (event as CustomEvent).detail;
      if (typeof id !== 'string') return;

      if (id.startsWith(TASK_FROM_SEARCH)) {
        void createTask?.(id.slice(TASK_FROM_SEARCH.length));

        return;
      }

      items.find(candidate => candidate.id === id)?.onClick();
    };

    window.addEventListener(LAUNCHER_RUN_EVENT, handle);

    return () => window.removeEventListener(LAUNCHER_RUN_EVENT, handle);
  }, [items, createTask]);

  return null;
}

/** The agent the main window has stored, without touching the stored copy. */
async function storedAgentSubject(): Promise<string | undefined> {
  try {
    const stored = ((await get(AGENT_IDB_KEY)) ??
      (await get(AGENT_FALLBACK_KEY))) as { subject?: string } | undefined;

    return stored?.subject;
  } catch {
    return undefined;
  }
}

/**
 * Whether this window runs on another identity or server than the main one
 * has stored since. Both are read once at boot, so the hidden launcher must
 * start over; drives and other settings follow `storage` events instead.
 */
export function launcherIsStale(
  current: { server?: string; agent?: string },
  stored: { server?: string; agent?: string },
): boolean {
  return (
    (!!stored.server && stored.server !== current.server) ||
    (!!stored.agent && stored.agent !== current.agent)
  );
}

/**
 * Launcher window: each time it is shown, adopt the main window's state. The
 * window lives hidden between uses, so what it loaded can be old. A changed
 * agent or server reloads the page; with no local database leader yet, ask
 * for one again.
 */
export function useLauncherSync(): void {
  const store = useStore();

  useEffect(() => {
    const sync = async () => {
      const stale = launcherIsStale(
        { server: store.getServerUrl(), agent: store.getAgent()?.subject },
        {
          server: serverURLStorage.get(),
          agent: await storedAgentSubject(),
        },
      );

      if (stale) {
        window.location.reload();

        return;
      }

      store.getClientDb()?.reconnectLeader();
    };

    const onShow = () => void sync();

    window.addEventListener(LAUNCHER_SHOW_EVENT, onShow);

    return () => window.removeEventListener(LAUNCHER_SHOW_EVENT, onShow);
  }, [store]);
}
