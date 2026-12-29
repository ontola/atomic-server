import {
  core,
  dataBrowser,
  useCanWrite,
  useDrive,
  useResource,
  useStore,
  useString,
  type Store,
} from '@tomic/react';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { useQueryScopeHandler } from '../hooks/useQueryScope';
import { useNewRoute } from '../helpers/useNewRoute';
import { useFavorites } from '../hooks/useFavorites';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { fetchPrivateDriveSubject } from '../helpers/privateDrive';
import { useInlineTitleAffordances } from '@tomic/resource-ui/hooks/useInlineTitleAffordances';
import {
  newContextItem,
  useAISidebar,
} from '../components/AI/AISidebarContext';
import { type AIAtomicResourceMessageContext } from '@chunks/AI/types';
import { useRightPanel } from '../components/RightPanel/RightPanelContext';
import type { ActionContext } from './types';

/** Capabilities and callbacks the consuming surface provides. */
export interface ActionContextOverrides {
  /** The drive of the resource, when it may not be the open one. */
  drive?: string;
  /** Leaves out what changes the resource. */
  readOnly?: boolean;
  external?: boolean;
  showCodeUsageDialog?: () => void;
  openEmojiPicker?: () => void;
  openPluginRun?: () => void;
  pluginClass?: string;
  openCoverPicker?: () => void;
  openMoveDialog?: () => void;
  onAfterDelete?: () => void;
  toggleSidebar?: () => void;
}

/** Fields needed to assemble an ActionContext outside a React render. */
export interface BuildActionContextInput {
  subject: string;
  store: Store;
  navigate: (to: string) => void;
  favorites: string[];
  addFavorite: (subject: string) => void;
  removeFavorite: (subject: string) => void;
  currentSubject?: string;
  drive?: string;
  addToChat?: () => void;
  openComments?: () => void;
  enableScope?: () => void;
  addChild?: () => void;
  toggleSidebar?: () => void;
}

/**
 * Build an {@link ActionContext} from already-resolved store state — used by
 * AI tools, which run after the subject is known.
 */
export async function buildActionContext(
  input: BuildActionContextInput,
): Promise<ActionContext> {
  const resource = await input.store.getResource(input.subject);
  const agent = input.store.getAgent();
  const canWrite =
    !!agent?.subject &&
    (resource.new || (await resource.canWrite(agent.subject))[0]) &&
    input.store.getAgent() === agent;

  return {
    store: input.store,
    navigate: input.navigate,
    subject: input.subject,
    resource,
    canWrite,
    currentSubject: input.currentSubject,
    pathname: typeof window === 'undefined' ? '' : window.location.pathname,
    isFavorite: input.favorites.includes(input.subject),
    addFavorite: input.addFavorite,
    removeFavorite: input.removeFavorite,
    addToChat: input.addToChat ?? (() => undefined),
    openComments: input.openComments ?? (() => undefined),
    enableScope: input.enableScope ?? (() => undefined),
    addChild: input.addChild ?? (() => undefined),
    drive: input.drive,
    parent: resource.get(core.properties.parent) as string | undefined,
    trashFolder: input.store.peekTrashFolder(input.drive),
    privateDrive: agent && (await fetchPrivateDriveSubject(input.store, agent)),
    titleAffordancesInline: false,
    toggleSidebar: input.toggleSidebar,
  };
}

/**
 * Assembles the {@link ActionContext} for a target resource — everything the
 * action definitions need at render (available/disabled/label) and run time.
 */
export function useActionContext(
  subject: string,
  { drive: ownDrive, readOnly, ...overrides }: ActionContextOverrides = {},
): ActionContext {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const resource = useResource(subject);
  const canWrite = useCanWrite(resource) && !readOnly;
  const [currentSubject] = useCurrentSubject();
  const { enableScope } = useQueryScopeHandler(subject);
  const addChild = useNewRoute(subject);
  const [favorites, addFavorite, removeFavorite] = useFavorites();
  const { setContextItems, isOpen, setIsOpen } = useAISidebar();
  const [openDrive] = useDrive();
  const drive = ownDrive ?? openDrive;
  const [parent] = useString(resource, core.properties.parent);
  const driveResource = useResource(drive, { drive: ownDrive });
  const [trashFolder] = useString(
    driveResource,
    dataBrowser.properties.trashFolder,
  );
  const titleAffordancesInline = useInlineTitleAffordances();
  const { setPanelOpen } = useRightPanel();
  const { privateDrive, loading: findingPrivateDrive } = usePrivateDrive();

  const addToChat = () => {
    setContextItems(prev => [
      ...prev.filter(
        x => x.type !== 'atomic-resource' || x.subject !== subject,
      ),
      newContextItem({
        type: 'atomic-resource',
        subject,
      } as AIAtomicResourceMessageContext),
    ]);

    if (!isOpen) {
      setIsOpen(true);
    }
  };

  // The page's own thread has no target subject; anything else does.
  const openComments = () =>
    setPanelOpen(
      'comments',
      true,
      subject === currentSubject ? undefined : subject,
    );

  return {
    store,
    navigate,
    subject,
    resource,
    canWrite,
    currentSubject,
    pathname: window.location.pathname,
    isFavorite: favorites.includes(subject),
    addFavorite,
    removeFavorite,
    addToChat,
    openComments,
    enableScope,
    addChild,
    drive,
    parent,
    trashFolder,
    privateDrive: findingPrivateDrive ? undefined : privateDrive,
    titleAffordancesInline,
    ...overrides,
  };
}
