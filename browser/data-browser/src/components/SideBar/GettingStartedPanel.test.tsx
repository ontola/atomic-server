// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OnboardingTasks, practiceTasks } from './GettingStartedPanel';

const store = {};
const here = { subject: 'drive' };
let writers = ['me'];
let hidden: string[] = [];
let welcome: string | undefined;
const fresh = new WeakMap<object, { drive: string; table: string }>();

vi.mock('@tomic/react', () => ({
  core: { properties: { write: 'write' } },
  useArray: () => [writers],
  useCanWrite: () => true,
  useCurrentAgent: () => [{ subject: 'me' }],
  useResource: () => here,
  useStore: () => store,
  canonicalizeScheme: (id: string) => id,
}));
vi.mock('@helpers/AppSettings', () => ({
  useSettings: () => ({ drive: here.subject }),
}));
vi.mock('@components/AI/AISettingsContext', () => ({
  useAISettings: () => ({ enableAI: true }),
}));
vi.mock('@hooks/useIsPrivateDrive', () => ({ useIsPrivateDrive: () => false }));
vi.mock('@hooks/useLocalStorage', () => ({
  useLocalStorage: () => [hidden, vi.fn()],
}));
vi.mock('@hooks/useOnboardingProgress', () => ({
  onboardingKeys: { welcomeDrive: () => 'welcome' },
  useEditedWelcomeDocument: () => false,
}));
vi.mock('@hooks/useUserSetting', () => ({
  userSettingProps: {},
  useUserSetting: () => [welcome],
}));
vi.mock('@helpers/startWelcomeDrive', () => ({
  get newWelcomeDrive() {
    return fresh;
  },
}));
vi.mock('@helpers/tasks/onboardingBoard', () => ({}));
let accountService: string | undefined;
vi.mock('@helpers/managed/cloudSync', () => ({
  getAccountServiceUrl: () => accountService,
}));
let native = false;
vi.mock('@helpers/tauri', () => ({ isRunningInTauri: () => native }));

it('never renders a second panel, link or progress list in the sidebar', () => {
  const render = () => renderToStaticMarkup(<OnboardingTasks />);
  expect(render()).toBe('');
  welcome = here.subject;
  expect(render()).toBe('');
  fresh.set(store, { drive: here.subject, table: 'tasks' });
  expect(render()).toBe('');
  hidden = ['gettingstarted'];
  expect(render()).toBe('');
  writers = ['another owner'];
  expect(render()).toBe('');
});

it('leads with personal setup and creation, leaving the task controls for last', () => {
  const steps = practiceTasks(true, true);
  expect(steps.slice(0, 4).map(step => step.id)).toEqual([
    'profile',
    'name',
    'edit',
    'create',
  ]);
  expect(steps.slice(-2).map(step => step.id)).toEqual(['timer', 'finish']);
  expect(steps.at(-2)?.description).toContain('Pause');
  expect(steps.at(-1)?.description).toContain('circle');
  expect(steps.every(step => step.title && step.description)).toBe(true);
  expect(new Set(steps.map(step => step.id)).size).toBe(steps.length);
  expect(steps.map(step => step.id)).toEqual(
    expect.arrayContaining([
      'create',
      'name',
      'invite',
      'ai',
      'app',
      'desktop',
    ]),
  );
});

it('asks to register before inviting, only where there is an account service', () => {
  const ids = () => practiceTasks(true, true).map(step => step.id);
  expect(ids()).not.toContain('save');
  accountService = 'https://accounts.example';

  try {
    expect(ids().indexOf('save')).toBe(ids().indexOf('invite') - 1);
    expect(practiceTasks(false, true).map(step => step.id)).not.toContain(
      'save',
    );
  } finally {
    accountService = undefined;
  }
});

it('never asks people to share or rename their private drive or use unavailable tools', () => {
  const ids = practiceTasks(false, false).map(step => step.id);
  expect(ids).toEqual([
    'profile',
    'table',
    'form',
    'message',
    'desktop',
    'timer',
    'finish',
  ]);
});

it.each([
  ['Macintosh', 0, false, 'desktop'],
  ['Macintosh', 5, false, 'mobile'],
  ['Android', 1, false, 'mobile'],
  ['iPhone', 1, true, 'desktop'],
  ['Macintosh', 0, true, 'mobile'],
] as const)(
  'picks one installation task for %s with %i touch points and installed=%s',
  (userAgent, maxTouchPoints, installed, expected) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
    native = installed;

    try {
      const ids = practiceTasks(true, true).map(task => task.id);
      expect(ids.filter(id => id === 'mobile' || id === 'desktop')).toEqual([
        expected,
      ]);
      expect(ids).not.toContain('save');
    } finally {
      native = false;
      vi.unstubAllGlobals();
    }
  },
);
