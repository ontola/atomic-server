// @vitest-environment jsdom
// @wc-ignore-file
import type { PropsWithChildren } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';

const navigate = vi.hoisted(() => vi.fn());
const grantAgent = vi.hoisted(() => vi.fn());
const settings = vi.hoisted(() => ({
  agent: { subject: 'did:ad:agent:me' } as { subject: string } | undefined,
  drive: 'did:ad:drive' as string | undefined,
}));

vi.mock('@tomic/react', () => ({
  GrantAgentError: class extends Error {},
  agentSubjectFromPublicKey: (key: string) => ({
    subject: `did:ad:agent:${key}`,
  }),
  grantAgent,
  useStore: () => ({ getServerUrl: () => 'http://localhost' }),
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => settings,
}));
vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => navigate,
}));
vi.mock('../helpers/connectedApps', () => ({
  rememberConnectedApp: () => Promise.resolve(),
}));
vi.mock('../helpers/navigation', () => ({
  constructOpenURL: (subject: string) => `/app/show?subject=${subject}`,
}));
vi.mock('./RootRoutes', () => ({ appRoute: {} }));
vi.mock('../components/ConnectAppForm', () => ({
  ConnectPage: ({ children }: PropsWithChildren) => <main>{children}</main>,
  ConnectAppForm: ({ onAllow }: { onAllow: () => void }) => (
    <button onClick={onAllow}>Allow</button>
  ),
  toggleSubject: () => [],
  useConnectableDrives: () => ({
    privateDrive: 'did:ad:drive',
    homeLoading: false,
    catalog: { subjects: ['did:ad:drive'] },
    available: ['did:ad:drive'],
    unavailable: [],
  }),
}));

const { ConnectAgentRoute } = await import('./ConnectAgentRoute');
const { paths } = await import('./paths');

afterEach(cleanup);

beforeEach(() => {
  navigate.mockReset();
  grantAgent.mockReset().mockResolvedValue(undefined);
  settings.drive = 'did:ad:drive';
  vi.spyOn(ConnectAgentRoute, 'useSearch').mockReturnValue({
    key: 'appkey',
    name: 'Claude',
    write: false,
    target: [],
  } as never);
});

async function allow() {
  const Page = ConnectAgentRoute.options.component!;
  render(
    <ThemeProvider theme={buildTheme()}>
      <Page />
    </ThemeProvider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  });
}

it('takes the person back to their drive once connected', async () => {
  await allow();

  expect(screen.getByRole('heading', { name: 'Connected' })).toBeTruthy();
  expect(screen.getByText(/Claude can now read what you shared/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open your drive' }));
  expect(navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:drive');

  fireEvent.click(screen.getByRole('button', { name: 'Account settings' }));
  expect(navigate).toHaveBeenLastCalledWith(paths.accountSettings);
});

it('goes to the app home when no drive is open', async () => {
  settings.drive = undefined;
  await allow();

  fireEvent.click(screen.getByRole('button', { name: 'Open Atomic' }));
  expect(navigate).toHaveBeenCalledWith('/');
});
