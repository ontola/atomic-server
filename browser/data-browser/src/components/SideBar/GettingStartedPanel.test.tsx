// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { GettingStartedPanel } from './GettingStartedPanel';

const markDesktopDownloadOpened = vi.hoisted(() => vi.fn());

type Step = { id: string; done: boolean; needs?: string };
let steps: Step[] = [];
let advancedSteps: Step[] = [];
let agent: string | undefined = 'did:ad:agent:me';
let writers = ['did:ad:agent:me'];
let isPrivate = false;
let canEdit = true;
let unhosted = true;
let expanded = true;

vi.mock('@tomic/react', () => ({
  core: { properties: { name: 'name', write: 'write' } },
  useResource: () => drive,
  useCanWrite: () => canEdit,
  useArray: () => [writers],
  server: { classes: { drive: 'drive' } },
  useString: () => ['Welcome to Atomic'],
  useCurrentAgent: () => [agent ? { subject: agent } : undefined],
  useStore: () => ({
    isUnhostedDrive: (subject: string) =>
      unhosted && subject === 'did:ad:drive',
  }),
}));
vi.mock('./syncStatus', () => ({
  useSyncStatus: () => ({ drive: 'did:ad:drive' }),
}));
vi.mock('@helpers/useNewRoute', () => ({
  useNewRoute: () => vi.fn(),
}));
vi.mock('@hooks/useOnboardingProgress', () => ({
  useOnboardingProgress: () => ({
    steps,
    doneCount: steps.filter(s => s.done).length,
    advancedSteps,
    advancedDoneCount: advancedSteps.filter(s => s.done).length,
    markDesktopDownloadOpened,
  }),
}));
vi.mock('@hooks/useUserSetting', () => ({
  userSettingProps: {},
  useUserSetting: () => [expanded, () => {}],
}));
vi.mock('@hooks/useIsPrivateDrive', () => ({
  useIsPrivateDrive: () => isPrivate,
}));
vi.mock('@hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => () => {},
}));
vi.mock('@components/AI/AISidebarContext', () => ({
  useAISidebar: () => ({ openChat: () => {}, askAI: () => {} }),
}));
vi.mock('@components/SaveWork/saveWorkDialogState', () => ({
  openSaveWorkDialog: vi.fn(),
}));
vi.mock('@components/Share/shareDialogState', () => ({
  openShareDialog: () => {},
}));
vi.mock('@helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'did:ad:drive', showSidebarIcons: true }),
}));
vi.mock('../Dialog', () => ({
  Dialog: () => null,
  useDialog: () => [{}, () => {}, () => {}, false],
}));
vi.mock('@views/Conversation/NewMessageDialog', () => ({
  NewMessageDialogBody: () => null,
}));
vi.mock('../UiHint', () => ({
  UiHint: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
let panelEnabled = true;
vi.mock('./usePanelList', () => ({
  Panel: { GettingStarted: 'gettingstarted' },
  usePanelList: () => ({
    enabledPanels: new Set(panelEnabled ? ['gettingstarted'] : []),
  }),
}));
vi.mock('@tomic/resource-ui/components/AtomicLink', () => ({
  AtomicLink: ({
    path,
    children,
  }: {
    path: string;
    children: React.ReactNode;
  }) => <a href={path}>{children}</a>,
}));
const drive: never = {
  subject: 'did:ad:drive',
  get: (p: string) => (p === 'write' ? writers : 'Welcome to Atomic'),
} as never;
const render = (
  placement: 'sidebar' | 'page' | 'tasks' = 'tasks',
  reveal = false,
) =>
  renderToStaticMarkup(
    <ThemeProvider theme={{ colors: {} } as unknown as DefaultTheme}>
      <GettingStartedPanel placement={placement} reveal={reveal} />
    </ThemeProvider>,
  );
const fresh = (): Step[] =>
  ['name', 'create', 'invite', 'save'].map(id => ({
    id,
    done: false,
  }));

const freshAdvanced = (): Step[] =>
  ['table', 'form', 'ai', 'app', 'message', 'desktop'].map(id => ({
    id,
    done: false,
  }));

beforeEach(() => {
  steps = fresh();
  advancedSteps = freshAdvanced();
  agent = 'did:ad:agent:me';
  writers = ['did:ad:agent:me'];
  isPrivate = false;
  canEdit = true;
  panelEnabled = true;
  unhosted = true;
  expanded = true;
});

describe('GettingStartedPanel', () => {
  it('only links to the group from the sidebar, with its current count', () => {
    steps[0].done = true;
    const link = render('sidebar');
    expect(link).toContain('href="/app/my-tasks?gettingStarted=true"');
    expect(link).toContain('Getting started');
    expect(link).toContain('1 of 4');
    expect(link).not.toContain('Name your drive');
    expect(link).not.toContain('guest-save-row');
    steps = steps.map(s => ({ ...s, done: true }));
    expect(render('sidebar')).toContain('Next steps');
  });

  it('respects the saved fold unless the shortcut requests the steps', () => {
    expanded = false;
    expect(render()).toContain('aria-expanded="false"');
    expect(render()).not.toContain('Name your drive');
    expect(render('tasks', true)).toContain('aria-expanded="true"');
    expect(render('tasks', true)).toContain('Name your drive');
  });

  it('can be hidden from the sidebar, but stays on both pages', () => {
    panelEnabled = false;
    expect(render('sidebar')).toBe('');
    expect(render()).toContain('getting-started-tasks');
    expect(render('page')).toContain('getting-started-page');
  });

  it('shows the count and every step, as rows, without a blocked row', () => {
    steps[0].done = true;
    const html = render();

    expect(html).toMatch(/1\s*(<!-- -->)?\s*of/);
    for (const title of [
      'Name your drive',
      'Make something',
      'Invite someone',
      'Register with email',
    ])
      expect(html).toContain(title);
  });

  it('keeps hints in the tooltip and done rows inert', () => {
    steps[0].done = true;
    const html = render();

    const row = (title: string) =>
      html.split('<button').find(b => b.includes(`>${title}<`));
    expect(row('Name your drive')).toContain('title="Give your drive a name');
    expect(row('Name your drive')).toContain('disabled=""');
    expect(row('Invite someone')).not.toContain('disabled=""');
  });

  it('renders the same steps as a drive page section, without the panel', () => {
    const html = render('page');

    expect(html).toContain('data-testid="getting-started-page"');
    expect(html).not.toContain('<h2>Getting started</h2>');
    expect(html).toContain('Getting started');
    expect(html).toMatch(/0\s*(<!-- -->)?\s*of/);
    expect(html).toContain('Name your drive');
    expect(html).toContain('Register with email');
    steps = steps.map(s => ({ ...s, done: true }));
    advancedSteps = advancedSteps.map(s => ({ ...s, done: true }));
    expect(render('page')).toBe('');
  });

  it('moves on to the advanced round once the basics are done, then goes', () => {
    steps = steps.map(s => ({ ...s, done: true }));
    const html = render();

    expect(html).toContain('Next steps');
    expect(html).not.toContain('Getting started');
    expect(html).toMatch(/0\s*(<!-- -->)?\s*of\s*(<!-- -->)?\s*6/);
    expect(html).toContain('Make a table');
    expect(html).toContain('Make a form');
    expect(html).toContain('Talk to the AI');
    expect(html).toContain('Build an app with AI');
    expect(html).toContain('Send someone a message');
    expect(html).toContain('Get the desktop app');
    expect(html).not.toContain('Name your drive');
    advancedSteps[2].needs = 'ai-source';
    expect(render()).toContain('Needs an AI source');
    advancedSteps[0].done = true;
    expect(render()).toMatch(/1\s*(<!-- -->)?\s*of/);
    advancedSteps = advancedSteps.map(s => ({ ...s, done: true }));
    expect(render()).toBe('');
  });

  it('says the work is only on this device exactly when the drive is unhosted', () => {
    expect(render()).toContain('guest-save-row');
    expect(render()).toContain('Only saved on this device');

    // A drive this node stores, as Get started makes on a node.
    unhosted = false;
    expect(render()).toContain('guest-save-row');
    expect(render()).not.toContain('Only saved on this device');
  });

  it.each(['sidebar', 'tasks', 'page'] as const)(
    "is gone in %s when finished, read-only, private or someone else's",
    placement => {
      steps = steps.map(s => ({ ...s, done: true }));
      advancedSteps = advancedSteps.map(s => ({ ...s, done: true }));
      expect(render(placement)).toBe('');
      steps = fresh();
      canEdit = false;
      expect(render(placement)).toBe('');
      canEdit = true;
      isPrivate = true;
      expect(render(placement)).toBe('');
      isPrivate = false;
      writers = ['did:ad:agent:other', 'did:ad:agent:me'];
      expect(render(placement)).toBe('');
    },
  );

  it('says the drive is only on this device until its backup lands, also after registering', () => {
    const saveRow = () =>
      render()
        .split('<button')
        .find(b => b.includes('guest-save-row'));

    expect(saveRow()).toContain('Register with email');
    expect(saveRow()).toContain('Only saved on this device');

    steps[3] = { id: 'save', done: false, needs: 'backup' };
    expect(saveRow()).toContain('Back up this drive');
    expect(saveRow()).toContain('Only saved on this device');

    steps[3] = { id: 'save', done: true };
    expect(saveRow()).toBeUndefined();
  });
});
