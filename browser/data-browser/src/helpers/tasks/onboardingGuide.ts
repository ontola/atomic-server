import {
  core,
  dataBrowser,
  preferencesSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  ONBOARDING_BOARD_ID,
  WELCOME_TASKS_ID,
} from '@tomic/table-page/TablePage/newTask';
import {
  dismissUiHint,
  isUiHintTargetShown,
  showUiHint,
  type UiHintTarget,
} from '../../hooks/uiHint';
import { paths } from '../../routes/paths';
import { isEmbedded } from '../embedMode';
import { hasActionsHost, openPractice } from '../../embed/hostActions';
import { constructOpenURL, constructURL } from '../navigation';
import { onboardingTaskId } from './onboardingBoard';

/** Practice assignments that teach another part of the app point to that
 * control. Timer and checkbox exercises still open the interactive board. */
function lesson(id: string): [UiHintTarget, string] | undefined {
  switch (id) {
    case 'profile':
      return ['profile-name', 'Enter your name here'];
    case 'name':
      return ['drive-title', 'Click to name your drive'];
    case 'invite':
      return ['share-button', 'Share this drive here'];
    case 'create':
      return ['new-row', 'Choose New to see what you can make'];
    case 'table':
      return ['new-table', 'Make a table here'];
    case 'form':
      return ['new-row', 'Click New, then choose Form'];
    case 'ai':
      return ['ai-button', 'Talk to the AI here'];
    case 'app':
      return ['ai-button', 'Build an app with AI here'];
    case 'save':
      return ['save-row', 'Open Sync & devices here'];
    case 'message':
      return ['new-message', 'Send a message here'];
  }
}

interface GuideNavigation {
  drive: string;
  sideBarDockable: boolean;
  setSideBarLocked: (open: boolean) => void;
}

export function openTaskGuide(
  row: Resource,
  store: Store,
  settings: GuideNavigation,
  navigate: (url: string) => Promise<void>,
): boolean {
  const step = onboardingTaskId(row.get(core.properties.localId));
  if (!step) return false;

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

  const hint = lesson(step);
  const board = row.get(core.properties.parent);

  // What the lessons point at is the Flutter app's own there: it opens the
  // place, or the page shows the board with the task's instructions above it.
  if (isEmbedded()) {
    if (!hint || !hasActionsHost() || typeof board !== 'string') return false;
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
  if (!hint || !me || typeof board !== 'string') return false;
  const [target, text] = hint;

  const point = async () => {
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

    if (
      !eligible ||
      (drive === home &&
        (target === 'drive-title' || target === 'share-button'))
    ) {
      await navigate(constructOpenURL(row.subject));

      return;
    }

    dismissUiHint();
    const inSidebar =
      target === 'new-row' || target === 'new-table' || target === 'save-row';
    const here =
      inSidebar || (target === 'ai-button' && isUiHintTargetShown(target));

    if (target === 'profile-name') {
      await navigate(paths.profileSettings);
    } else if (target === 'new-message') {
      await navigate(paths.messages);
    } else if (!here || settings.drive !== drive) {
      // Share and New belong to the Welcome drive even when the assignment
      // was opened from another drive.
      await navigate(constructOpenURL(drive));
    }

    if (inSidebar || !settings.sideBarDockable)
      settings.setSideBarLocked(inSidebar);
    showUiHint(target, text, {
      nudge: true,
      force: true,
      scope: target === 'drive-title' ? drive : undefined,
    });
  };

  void point().catch(error => store.notifyError(error as Error));

  return true;
}
