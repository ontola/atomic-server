import { useCallback, useMemo } from 'react';
import {
  isJSONObject,
  useStore,
  type JSONObject,
  type JSONValue,
} from '@tomic/react';
import { useSettings } from '../../helpers/AppSettings';
import { userSettingProps, useUserSetting } from '../../hooks/useUserSetting';

export enum Panel {
  Notifications = 'notifications',
  Tasks = 'tasks',
  Messages = 'messages',
  Favorites = 'favorites',
  SharedWithMe = 'sharedwithme',
  AIChats = 'aichats',
  Ontologies = 'ontologies',
  Apps = 'apps',
}

/** Keep More and the panel chooser in the same order as the sidebar. */
export function availablePanels(signedIn: boolean) {
  return signedIn ? Object.values(Panel) : [Panel.Ontologies, Panel.Apps];
}

/** Panels that stay hidden until someone turns them on; the rest shows. */
const DEFAULT_OFF: Panel[] = [Panel.Ontologies];

/**
 * What the person turned on or off, by panel name. Panels left alone are not in
 * it, and other apps store names this one does not know.
 */
type PanelChoices = JSONObject;

const NO_CHOICES: PanelChoices = {};

/** Tolerates a malformed stored value. */
const asChoices = (value: JSONValue): PanelChoices =>
  isJSONObject(value) ? value : NO_CHOICES;

const LEGACY_OPTED_IN = 'atomic.sidebar-panels';
const LEGACY_HIDDEN = 'atomic.sidebar-hidden-panels';

const panelsKey = (agent?: string) =>
  `atomic.sidebar-panels:${agent ?? 'anonymous'}`;

/**
 * Panels used to be two lists per device: the opt-in ones that are on
 * (`sidebar-panels`) and the others that are hidden. Copies what differs from
 * the defaults into this agent's key, unless that has a value, so
 * `useUserSetting` moves it onto the drive. The first account to sign in takes
 * the lists along, so no later one starts with someone else's choices.
 */
function carryOverLegacyPanels(key: string, signedIn: boolean): void {
  try {
    const legacy = [LEGACY_OPTED_IN, LEGACY_HIDDEN];
    if (legacy.every(k => localStorage.getItem(k) === null)) return;

    if (localStorage.getItem(key) === null) copyLegacyPanels(key);
    if (signedIn) legacy.forEach(k => localStorage.removeItem(k));
  } catch {
    // Unreadable storage: the defaults apply.
  }
}

function copyLegacyPanels(key: string): void {
  const read = (legacyKey: string): unknown =>
    JSON.parse(localStorage.getItem(legacyKey) ?? 'null');
  const optedIn = read(LEGACY_OPTED_IN);
  const hidden = read(LEGACY_HIDDEN);
  const choices: PanelChoices = {};

  if (Array.isArray(optedIn)) {
    if (optedIn.includes(Panel.Ontologies)) choices[Panel.Ontologies] = true;
    if (!optedIn.includes(Panel.AIChats)) choices[Panel.AIChats] = false;
  }

  if (Array.isArray(hidden)) {
    for (const panel of Object.values(Panel)) {
      // The other list decided about these two.
      if (panel === Panel.Ontologies || panel === Panel.AIChats) continue;
      if (hidden.includes(panel)) choices[panel] = false;
    }
  }

  if (Object.keys(choices).length > 0) {
    localStorage.setItem(key, JSON.stringify(choices));
  }
}

/** Which panels the person shows, kept with their other settings on their
 * personal drive (see `useUserSetting`). */
export const usePanelList = (): {
  enabledPanels: Set<Panel>;
  enablePanel: (panel: Panel) => void;
  disablePanel: (panel: Panel) => void;
} => {
  const store = useStore();
  const { agent } = useSettings();
  const key = panelsKey(agent?.subject);
  carryOverLegacyPanels(key, !!agent);

  const onSaveError = useCallback(
    (error: unknown) => store.notifyError(error),
    [store],
  );
  const [stored, setStored] = useUserSetting<PanelChoices>(
    userSettingProps.sidebarPanels,
    key,
    NO_CHOICES,
    onSaveError,
  );

  const choose = useCallback(
    (panel: Panel, shown: boolean) =>
      setStored(current => ({ ...asChoices(current), [panel]: shown })),
    [setStored],
  );
  const enablePanel = useCallback(
    (panel: Panel) => choose(panel, true),
    [choose],
  );
  const disablePanel = useCallback(
    (panel: Panel) => choose(panel, false),
    [choose],
  );

  const enabledPanels = useMemo(() => {
    const choices = asChoices(stored);

    return new Set(
      Object.values(Panel).filter(panel => {
        const choice = choices[panel];

        return typeof choice === 'boolean'
          ? choice
          : !DEFAULT_OFF.includes(panel);
      }),
    );
  }, [stored]);

  return { enabledPanels, enablePanel, disablePanel };
};

/** The name each panel shows in its header and in the panel menu. */
export const panelTitle = (panel: Panel): string => {
  switch (panel) {
    case Panel.Ontologies:
      return 'Ontologies';
    case Panel.AIChats:
      return 'AI Chats';
    case Panel.Notifications:
      return 'Notifications';
    case Panel.Tasks:
      return 'My tasks';
    case Panel.Messages:
      return 'Messages';
    case Panel.Favorites:
      return 'Favorites';
    case Panel.SharedWithMe:
      return 'Shared with me';
    case Panel.Apps:
      return 'Apps';
  }
};
