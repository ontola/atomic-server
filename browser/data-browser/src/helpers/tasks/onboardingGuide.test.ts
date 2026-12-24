// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  forms,
  preferencesSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { WELCOME_TASKS_ID } from '@tomic/table-page/TablePage/newTask';
import { subscribeSaveWorkDialog } from '../../components/SaveWork/saveWorkDialogState';
import { paths } from '../../routes/paths';
import {
  openTaskGuide,
  provideTaskGuideActions,
  type TaskGuideActions,
} from './onboardingGuide';

const share = vi.hoisted(() => vi.fn());
vi.mock('../../components/Share/shareDialogState', () => ({
  openShareDialog: share,
}));

const HOME = 'atomic:home';
const WELCOME = 'atomic:welcome';
const save = vi.fn();
const actions = {
  linked: false,
  needsAccountForAI: false,
  create: vi.fn(),
  openAI: vi.fn(),
} satisfies TaskGuideActions;
let cleanUp: Array<() => void> = [];

const fake = (subject: string, values: Record<string, unknown>) =>
  ({ subject, get: (p: string) => values[p] }) as unknown as Resource;

/** Opens the task the way a click does. */
function click(
  step: string,
  given: Partial<TaskGuideActions> = {},
  { docked = true, boardParent = WELCOME } = {},
) {
  cleanUp.push(provideTaskGuideActions({ ...actions, ...given }));
  const resources: Record<string, Resource> = {
    [HOME]: fake(HOME, {
      [preferencesSchema.properties.welcomeDrive]: WELCOME,
    }),
    'atomic:board': fake('atomic:board', {
      [core.properties.localId]: WELCOME_TASKS_ID,
      [core.properties.parent]: boardParent,
    }),
  };
  const store = {
    getAgent: () => ({ subject: 'atomic:agent:me' }),
    privateDriveSubject: async () => HOME,
    getResource: async (subject: string) => resources[subject],
    notifyError: (error: Error) => {
      throw error;
    },
  } as unknown as Store;
  const navigate = vi.fn(async (_: string) => undefined);
  const setSideBarLocked = vi.fn();
  const setDrive = vi.fn();
  const handled = openTaskGuide(
    fake('atomic:task', {
      [core.properties.localId]: `atomic.onboarding.v1:${step}`,
      [core.properties.parent]: 'atomic:board',
    }),
    store,
    { drive: HOME, setDrive, sideBarDockable: docked, setSideBarLocked },
    navigate,
  );

  return { handled, navigate, setSideBarLocked, setDrive };
}

beforeEach(() => {
  vi.clearAllMocks();
  cleanUp = [subscribeSaveWorkDialog(save)];
});
afterEach(() => cleanUp.forEach(off => off()));

it('opens the register dialog in place, and closes the drawer on a phone', () => {
  const { handled, navigate, setSideBarLocked } = click(
    'save',
    {},
    { docked: false },
  );
  expect(handled).toBe(true);
  expect(save).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
  expect(setSideBarLocked).toHaveBeenCalledWith(false);
});

it('opens the backup of the drive once an account holds the identity', async () => {
  const { navigate } = click('save', { linked: true });
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith(
      `${paths.sync}&drive=${encodeURIComponent(WELCOME)}`,
    ),
  );
  expect(save).not.toHaveBeenCalled();
});

it('opens the Share dialog of the welcome drive', async () => {
  const { navigate } = click('invite');
  await vi.waitFor(() => expect(share).toHaveBeenCalledWith(WELCOME));
  expect(navigate).toHaveBeenCalledOnce();
});

it('never shares a drive the practice board does not belong to', async () => {
  const { navigate } = click('invite', {}, { boardParent: 'atomic:other' });
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(navigate.mock.calls[0][0]).toContain(
    encodeURIComponent('atomic:task'),
  );
  expect(share).not.toHaveBeenCalled();
});

it.each([
  ['table', dataBrowser.classes.table],
  ['form', forms.classes.form],
])('starts a new %s in the welcome drive', async (step, classSubject) => {
  click(step);
  await vi.waitFor(() =>
    expect(actions.create).toHaveBeenCalledWith(classSubject, WELCOME),
  );
});

it.each(['ai', 'app'])(
  'asks for an account when that is all %s waits for',
  step => {
    click(step, { needsAccountForAI: true });
    expect(save).toHaveBeenCalledOnce();
    expect(actions.openAI).not.toHaveBeenCalled();
  },
);

it('opens the AI panel in the welcome drive, on a new chat for an app', async () => {
  const { setDrive } = click('app');
  await vi.waitFor(() => expect(actions.openAI).toHaveBeenCalledWith(true));
  expect(setDrive).toHaveBeenCalledWith(WELCOME);
});

it.each(['timer', 'finish', 'desktop', 'mobile'])(
  'leaves %s to the board, where it is done',
  step => {
    expect(click(step).handled).toBe(false);
  },
);
