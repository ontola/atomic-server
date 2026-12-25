import {
  core,
  dataBrowser,
  forms,
  preferencesSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  ONBOARDING_BOARD_ID,
  WELCOME_TASKS_ID,
} from '@tomic/table-page/TablePage/newTask';
import { dismissUiHint, showUiHint } from '../../hooks/uiHint';
import { paths } from '../../routes/paths';
import { isEmbedded } from '../embedMode';
import { hasActionsHost, openPractice } from '../../embed/hostActions';
import { constructOpenURL, constructURL } from '../navigation';
import { openSaveWorkDialog } from '../../components/SaveWork/saveWorkDialogState';
import { openShareDialog } from '../../components/Share/shareDialogState';
import { onboardingTaskId, type OnboardingTaskId } from './onboardingBoard';

/** What a practice task can open that needs the app's dialogs and panels. */
export interface TaskGuideActions {
  /** An account already holds this identity. */
  linked: boolean;
  /** AI is off only because it needs an account. */
  needsAccountForAI: boolean;
  create: (classSubject: string, parent: string) => void;
  openAI: (newChat: boolean) => void;
}

let actions: TaskGuideActions | undefined;

/** `TaskGuideHost` is the one provider, mounted in the app chrome. */
export function provideTaskGuideActions(next: TaskGuideActions): () => void {
  actions = next;

  return () => {
    if (actions === next) actions = undefined;
  };
}

const HINT = { nudge: true, force: true };

const DIRECT = new Set<OnboardingTaskId>([
  'profile',
  'name',
  'create',
  'save',
  'invite',
  'table',
  'form',
  'message',
  'ai',
  'app',
]);

interface GuideNavigation {
  drive: string;
  setDrive: (drive: string) => void;
  sideBarDockable: boolean;
  setSideBarLocked: (open: boolean) => void;
}

/** Opening a practice task does what it says: one click opens the dialog, the
 * page or the panel where it is done. */
export function openTaskGuide(
  row: Resource,
  store: Store,
  settings: GuideNavigation,
  navigate: (url: string) => Promise<void>,
): boolean {
  const step = onboardingTaskId(row.get(core.properties.localId));
  if (!step) return false;

  // The Apps page of the board's drive, with the experimental apps (most of
  // the catalog) and services in view.
  if (step === 'connect') {
    const board = row.get(core.properties.parent);
    if (typeof board !== 'string') return false;
    dismissUiHint();
    if (!settings.sideBarDockable) settings.setSideBarLocked(false);
    void store
      .getResource(board)
      .then(table => {
        const drive = table.get(core.properties.parent);
        if (typeof drive === 'string' && drive !== settings.drive)
          settings.setDrive(drive);

        return navigate(constructURL(paths.apps, { experimental: 'true' }));
      })
      .catch(error => store.notifyError(error as Error));

    return true;
  }

  // The document itself is the exercise. Keep the task bar with its
  // instructions visible, including when opening a card from Kanban.
  if (step === 'edit') {
    const subject = row.get(dataBrowser.properties.about);
    if (typeof subject !== 'string') return false;
    dismissUiHint();
    if (!settings.sideBarDockable) settings.setSideBarLocked(false);
    void navigate(
      constructURL(paths.show, { subject, task: row.subject }),
    ).catch(error => store.notifyError(error as Error));

    return true;
  }

  const board = row.get(core.properties.parent);

  // What the lessons point at is the Flutter app's own there: it opens the
  // place, or the page shows the board with the task's instructions above it.
  if (isEmbedded()) {
    if (!DIRECT.has(step) || !hasActionsHost() || typeof board !== 'string')
      return false;
    const drive = row.get('https://atomicdata.dev/properties/drive');
    void openPractice(step, row.subject, typeof drive === 'string' ? drive : '')
      .then(async opened => {
        if (!opened)
          await navigate(
            constructURL(paths.show, { subject: board, task: row.subject }),
          );
      })
      .catch(error => store.notifyError(error as Error));

    return true;
  }

  const me = store.getAgent()?.subject;
  if (!me || typeof board !== 'string') return false;
  // The timer, checkbox and installation exercises open the board itself.
  if (!DIRECT.has(step)) return false;

  dismissUiHint();

  if (
    (step === 'save' && !actions?.linked) ||
    ((step === 'ai' || step === 'app') && actions?.needsAccountForAI)
  ) {
    if (!settings.sideBarDockable) settings.setSideBarLocked(false);
    openSaveWorkDialog();

    return true;
  }

  const open = async () => {
    const home = await store.privateDriveSubject();
    const table = await store.getResource(board);
    const personal = await store.getResource(home);
    if (store.getAgent()?.subject !== me) return;
    const welcome = personal.get(preferencesSchema.properties.welcomeDrive);
    const drive = typeof welcome === 'string' ? welcome : home;
    const id = table.get(core.properties.localId);
    const ownerDrive = table.get(core.properties.parent);
    const eligible =
      (id === WELCOME_TASKS_ID && ownerDrive === welcome) ||
      (id === ONBOARDING_BOARD_ID && ownerDrive === home);

    if (!eligible || (drive === home && (step === 'name' || step === 'invite')))
      return navigate(constructOpenURL(row.subject));

    // New is in the sidebar; everything else opens over the page.
    if (step === 'create' || !settings.sideBarDockable)
      settings.setSideBarLocked(step === 'create');

    switch (step) {
      case 'profile':
        await navigate(paths.profileSettings);
        showUiHint('profile-name', 'Enter your name here', HINT);
        break;
      case 'name':
        await navigate(constructOpenURL(drive));
        // The title is ready to type in (see `EditableTitle`).
        showUiHint('drive-title', 'Name your drive here', {
          ...HINT,
          scope: drive,
        });
        break;
      case 'create':
        // New belongs to the open drive.
        if (settings.drive !== drive) await navigate(constructOpenURL(drive));
        showUiHint('new-row', 'Choose New to see what you can make', HINT);
        break;
      case 'invite':
        await navigate(constructOpenURL(drive));
        openShareDialog(drive);
        break;
      case 'save':
        // Registered: what is left is the backup of this drive.
        await navigate(`${paths.sync}&drive=${encodeURIComponent(drive)}`);
        break;
      case 'table':
        actions?.create(dataBrowser.classes.table, drive);
        break;
      case 'form':
        actions?.create(forms.classes.form, drive);
        break;
      case 'message':
        await navigate(`${paths.messages}?new=true`);
        break;
      case 'ai':
      case 'app':
        // The panel closes when the drive changes, so switch first.
        if (settings.drive !== drive) {
          settings.setDrive(drive);
          await navigate(constructOpenURL(drive));
        }

        actions?.openAI(step === 'app');
        break;
    }
  };

  void open().catch(error => store.notifyError(error as Error));

  return true;
}
