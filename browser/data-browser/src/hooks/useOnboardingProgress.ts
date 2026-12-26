// @wc-ignore-file
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useSearch } from '@tanstack/react-router';
import {
  Client,
  contacts,
  core,
  dataBrowser,
  forms,
  StoreEvents,
  urls,
  useStore,
  useCollection,
  useCollectionPage,
  useCurrentAgent,
  useLoroDoc,
  unknownSubject,
  useResource,
  useResources,
  useString,
  readConnectionSubjects,
  readInstalledCatalogApps,
} from '@tomic/react';
import {
  WELCOME_PART_COUNT,
  WELCOME_WITH_TABLE_PART_COUNT,
  welcomeDriveTitle,
} from '../chunks/Templates/welcome';
import type { LoroEventBatch } from 'loro-crdt';
import { WELCOME_TASKS_ID } from '@tomic/table-page/TablePage/newTask';
import {
  ITEM_ID_ATTR,
  ITEM_TASK_ATTR,
} from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import { useVisibleDriveChildren } from './useVisibleDriveChildren';
import { canonicalizeScheme } from '@tomic/lib';
import { useAISettings } from '@components/AI/AISettingsContext';
import { useDriveChats } from '@components/SideBar/AIPanel';
import { useIsLinkedToAccount } from './useIsLinkedToAccount';
import { pendingInviteQuery } from '../helpers/pendingInvites';
import { usePrivateDrive } from './usePrivateDrive';
import { usePrivateDriveSync } from './usePrivateDriveSync';
import { useDriveApps } from '@chunks/AppPage/useDriveApps';
import { useInstallations } from '../views/Drive/useInstallations';
import { useConversations } from '@helpers/conversations/useConversations';
import { userSettingProps, useUserSetting } from './useUserSetting';
import {
  currentDevice,
  runningInstalled,
  type InstallDevice,
} from '../helpers/tasks/installation';
import {
  isBackedUpInVault,
  onVaultChanged,
} from '../helpers/managed/vaultAutoBackup';
import {
  onManagedBindingChanged,
  readManagedAccountBinding,
} from '../helpers/managed/binding';

export type OnboardingStepId =
  | 'profile'
  | 'name'
  | 'edit'
  | 'create'
  | 'ai'
  | 'invite'
  | 'save'
  | 'table'
  | 'form'
  | 'app'
  | 'message'
  | 'connect'
  | InstallDevice;

/** What a step is waiting for before its button can do anything. */
export type OnboardingNeed = 'ai-source' | 'backup';

export interface OnboardingStep {
  id: OnboardingStepId;
  done: boolean;
  needs?: OnboardingNeed;
}

/**
 * What the card shows is derived from what exists. The one fact that leaves no
 * trace to derive from, which drive is the Welcome drive, is a user setting on
 * the personal drive (`useUserSetting`); these keys are its offline fallback.
 */
export const onboardingKeys = {
  /** The drive `startWelcomeDrive` made; it stays the Welcome drive when renamed. */
  welcomeDrive: (agent?: string) => `atomic.gettingStarted.welcome:${agent}`,
};

const same = (a: string, b?: string) =>
  !!b && canonicalizeScheme(a) === canonicalizeScheme(b);

/** A drive keeps its first name until someone gives it one of their own. */
export function isDefaultDriveName(name: string | undefined): boolean {
  return (
    !name ||
    name === welcomeDriveTitle() ||
    /^(Welcome to Atomic|My drive( \d+)?|.+'s Drive)$/.test(name)
  );
}

export interface OnboardingInput {
  profileName?: string;
  driveName?: string;
  editedDocument?: boolean;
  /** Visible children of the drive the panel is for, and how many its template gave. */
  childCount: number;
  templateChildCount: number;
  hasAIChat: boolean;
  /** AI is offered at all; a guest in a hosted build has none until they register. */
  aiEnabled?: boolean;
  aiAvailable: boolean;
  /** Agents with rights on the panel's drive, other than the signed-in one. */
  otherAgentsOnDrives: boolean;
  /** An invite was sent for that drive (not necessarily accepted yet). */
  inviteSent?: boolean;
  accountLinked: boolean;
  /**
   * An account holds the identity, but the drive lives only on this device:
   * it is unhosted and Cloud Vault has no copy yet. Registering alone
   * does not save the work; the backup it turns on does.
   */
  onlyOnThisDevice?: boolean;
  /** Tables among the drive's visible children, and how many its template made. */
  tableCount?: number;
  templateTableCount?: number;
  hasForm?: boolean;
  /** The drive has at least one app. */
  hasApp?: boolean;
  /** The agent is in at least one conversation. */
  hasConversation?: boolean;
  /** The drive has an app from the catalog, or an installed or connected one. */
  hasConnectedApp?: boolean;
  device?: InstallDevice;
  installed?: boolean;
}

/** The steps in order, each with a derived `done` and, if blocked, why. */
export function deriveOnboardingSteps(
  input: OnboardingInput,
): OnboardingStep[] {
  return [
    { id: 'profile', done: !!input.profileName?.trim() },
    { id: 'name', done: !isDefaultDriveName(input.driveName) },
    { id: 'edit', done: !!input.editedDocument },
    { id: 'create', done: input.childCount > input.templateChildCount },
    { id: 'invite', done: input.otherAgentsOnDrives || !!input.inviteSent },
    {
      id: 'save',
      done: input.accountLinked && !input.onlyOnThisDevice,
      // Registered: what is left is the backup, not another sign-in.
      needs:
        input.accountLinked && input.onlyOnThisDevice ? 'backup' : undefined,
    },
  ];
}

/** The second round, shown once every basic step is done. */
export function deriveAdvancedSteps(input: OnboardingInput): OnboardingStep[] {
  const aiEnabled = input.aiEnabled ?? true;
  const steps: OnboardingStep[] = [
    {
      id: 'table',
      done: (input.tableCount ?? 0) > (input.templateTableCount ?? 0),
    },
    { id: 'form', done: !!input.hasForm },
    {
      id: 'ai',
      done: input.hasAIChat,
      needs: input.aiAvailable ? undefined : 'ai-source',
    },
    {
      id: 'app',
      done: !!input.hasApp,
      needs: input.aiAvailable ? undefined : 'ai-source',
    },
    { id: 'message', done: !!input.hasConversation },
    { id: 'connect', done: !!input.hasConnectedApp },
    // A mobile install cannot finish a desktop assignment (or vice versa).
    { id: input.device ?? 'desktop', done: !!input.installed },
  ];

  return steps.filter(
    step => aiEnabled || (step.id !== 'ai' && step.id !== 'app'),
  );
}

/**
 * Whether any email-invite Contact points at one of `drives`. Such a Contact
 * lives in the inviter's own private drive (see `pendingInvites.ts`), so it is
 * by construction one this agent created.
 */
export function hasInviteForDrives(
  invitedTargets: Array<string | undefined>,
  drives: string[],
): boolean {
  return invitedTargets.some(
    t => typeof t === 'string' && drives.some(d => same(d, t)),
  );
}

const subscribeToBackup = (listener: () => void) => {
  const offs = [onVaultChanged(listener), onManagedBindingChanged(listener)];

  return () => offs.forEach(off => off());
};

/** See {@link OnboardingInput.onlyOnThisDevice}. */
function useOnlyOnThisDevice(drive: string): boolean {
  const store = useStore();

  return useSyncExternalStore(
    subscribeToBackup,
    () =>
      !!readManagedAccountBinding() &&
      store.isUnhostedDrive(drive) &&
      !isBackedUpInVault(drive),
    () => false,
  );
}

/**
 * For "Connect an app": the drive has an Installation (a packaged app, or the
 * one behind a connected service), or one of its apps came from the catalog.
 * The catalog is only asked about while the drive has apps at all.
 */
function useHasConnectedApp(
  drive: string,
  appCount: number,
  watch: boolean,
): boolean {
  const store = useStore();
  const installations = useInstallations(drive);
  const [fromCatalog, setFromCatalog] = useState(false);

  useEffect(() => {
    // Only boards with a "Connect an app" row need this, so other drives
    // with apps don't read their installed catalog apps on every load.
    if (!watch || !appCount) return;
    let current = true;

    readInstalledCatalogApps(store, drive, property =>
      readConnectionSubjects(store, drive, property),
    ).then(
      found => current && setFromCatalog(found.length > 0),
      () => undefined,
    );

    return () => {
      current = false;
    };
  }, [store, drive, appCount, watch]);

  return installations.length > 0 || (appCount > 0 && fromCatalog);
}

/** What a checklist item keeps besides its text. */
const ITEM_ATTRS = new Set(['checked', ITEM_ID_ATTR, ITEM_TASK_ATTR]);

/** Whether a change of a document's body is one of its text. Checking an item
 * off, here or because its task was finished elsewhere, is not. */
export function isTextEdit(batch: LoroEventBatch): boolean {
  return batch.events.some(
    ({ diff }) =>
      diff.type !== 'map' ||
      Object.keys(diff.updated).some(key => !ITEM_ATTRS.has(key)),
  );
}

/** Whether the document of the task `edit` was edited here. Only the
 * editor's local body transactions count, never title changes, checked
 * items, initial layout or remote updates. The Welcome document says itself
 * what it is, so an edit before its tasks are looked up counts too. */
export function useEditedWelcomeDocument(task?: string) {
  const row = useResource(task);
  const [about] = useString(row, dataBrowser.properties.about);
  // Don't fetch a document just to follow progress in the sidebar.
  const current = useSearch({
    strict: false,
    select: search => search.subject,
  });
  const resource = useResource(
    current && Client.isValidSubject(current) ? current : undefined,
  );
  const [localId] = useString(resource, core.properties.localId);
  const subject = about ?? (localId === WELCOME_TASKS_ID ? current : undefined);
  const doc = useLoroDoc(resource);
  const [edited, setEdited] = useState<string>();

  useEffect(() => {
    if (!doc || !subject || same(subject, edited) || !same(subject, current))
      return;

    return doc.getMap('doc').subscribe(event => {
      if (
        event.by === 'local' &&
        event.origin === 'loroSyncPlugin' &&
        isTextEdit(event)
      )
        setEdited(subject);
    });
  }, [doc, subject, current, edited]);

  return !!subject && same(subject, edited);
}

export function useOnboardingProgress(
  drive: string,
  driveName?: string,
  practice?: { table: string; inDocument: boolean },
  editedDocument = false,
  watchConnect = false,
) {
  const [agent] = useCurrentAgent();
  const profile = useResource(agent?.subject ?? unknownSubject);
  const [profileName] = useString(profile, core.properties.name);
  const { privateDrive } = usePrivateDrive();
  const { enableAI, defaultChatModel, isProviderAvailable } = useAISettings();
  const chats = useDriveChats(privateDrive);
  const [welcomeDrive] = useUserSetting<string | undefined>(
    userSettingProps.welcomeDrive,
    onboardingKeys.welcomeDrive(agent?.subject),
    undefined,
  );
  const [installed, setInstalled] = useState(runningInstalled);
  useEffect(() => {
    if (installed) return;
    const onInstall = () => setInstalled(true);
    window.addEventListener('appinstalled', onInstall);

    return () => window.removeEventListener('appinstalled', onInstall);
  }, [installed]);
  const accountLinked = useIsLinkedToAccount();
  const onlyOnThisDevice = useOnlyOnThisDevice(drive);
  const { subjects } = useVisibleDriveChildren(drive);
  // The Welcome template fills its drive; anything past that is the person's.
  const isWelcome = same(drive, welcomeDrive);
  const children = isWelcome
    ? subjects
    : subjects.filter(subject => !same(subject, practice?.table));
  // Before the tasks were in its document it also came with a Tasks table.
  const welcomeTable = isWelcome && !practice?.inDocument;
  const templateChildCount = welcomeTable
    ? WELCOME_WITH_TABLE_PART_COUNT
    : isWelcome
      ? WELCOME_PART_COUNT
      : 0;
  // Already loaded by the children query above, so this adds no requests.
  const childResources = useResources(children);
  const childClasses = [...childResources.values()]
    .filter(r => {
      const key = r.get(core.properties.localId);

      return (
        typeof key !== 'string' ||
        !key.startsWith('installation:atomic.task-time.v1:')
      );
    })
    .map(r => r.getClasses());
  // Only the panel's own drive: fetching every saved drive to look for other
  // members hits legacy drives on dead servers on every render.
  const shared = same(drive, privateDrive) ? [] : [drive];
  const resources = useResources(shared);
  const others = [...resources.values()].some(r =>
    [r.get(core.properties.read), r.get(core.properties.write)]
      .flat()
      .some(
        a =>
          typeof a === 'string' &&
          a !== agent?.subject &&
          a !== urls.instances.publicAgent,
      ),
  );
  // The query the Share dialog's pending list uses. A query on the property
  // alone (any target) returns nothing in the browser, so this asks for the
  // panel's own drive, which is the drive the step is about.
  const { collection, ready, invalidateCollection } = useCollection(
    pendingInviteQuery(privateDrive, drive),
    { pageSize: 100 },
  );
  usePrivateDriveSync(privateDrive, invalidateCollection);
  // A filter on the property alone does not recognise a brand-new Contact as a
  // member, so an invite recorded in this session (the Share dialog) would
  // only show after a reload. Refresh when one is made.
  const store = useStore();
  useEffect(
    () =>
      store.on(StoreEvents.ResourceManuallyCreated, r => {
        const to = r.get(contacts.properties.invitedTo);

        if (typeof to === 'string' && same(to, drive))
          void invalidateCollection();
      }),
    [store, drive, invalidateCollection],
  );
  const inviteMembers = useCollectionPage(ready ? collection : undefined, 0);
  const inviteContacts = useResources(privateDrive ? inviteMembers : []);
  const inviteSent = hasInviteForDrives(
    [...inviteContacts.values()].map(r => {
      const t = r.get(contacts.properties.invitedTo);

      return typeof t === 'string' ? t : undefined;
    }),
    shared,
  );
  const conversations = useConversations();
  const basics: OnboardingInput = {
    profileName,
    driveName,
    editedDocument,
    childCount: children.length,
    templateChildCount,
    hasAIChat: chats.length > 0,
    aiEnabled: enableAI,
    aiAvailable: enableAI && isProviderAvailable(defaultChatModel.provider),
    otherAgentsOnDrives: others,
    inviteSent,
    accountLinked,
    onlyOnThisDevice,
  };
  // Practice tasks are independent, so an app may be created before an invite.
  const { apps } = useDriveApps(drive);
  const hasConnectedApp = useHasConnectedApp(drive, apps.length, watchConnect);
  const input: OnboardingInput = {
    ...basics,
    // The Welcome template's Tasks table is not the person's own.
    tableCount: childClasses.filter(c => c.includes(dataBrowser.classes.table))
      .length,
    templateTableCount: welcomeTable ? 1 : 0,
    hasForm: childClasses.some(c => c.includes(forms.classes.form)),
    hasApp: apps.length > 0,
    hasConversation: conversations.length > 0,
    hasConnectedApp,
    device: currentDevice(),
    installed,
  };
  const steps = deriveOnboardingSteps(input);
  const advancedSteps = deriveAdvancedSteps(input);
  const count = (list: OnboardingStep[]) => list.filter(s => s.done).length;

  return {
    steps,
    doneCount: count(steps),
    advancedSteps,
    advancedDoneCount: count(advancedSteps),
  };
}
