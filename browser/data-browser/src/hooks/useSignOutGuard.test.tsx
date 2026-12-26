// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../styling';
import { DialogGlobalContextProvider } from '../components/Dialog/DialogGlobalContextProvider';
import { paths } from '../routes/paths';
import { useSignOutGuard } from './useSignOutGuard';

const state = vi.hoisted(() => ({
  linked: false,
  backedUp: vi.fn(async (_subject: string, _options?: object) => false),
  navigate: vi.fn(),
  openSaveWork: vi.fn(),
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useCurrentAgent: () => [{ subject: 'did:ad:agent:me' }],
}));
vi.mock('./useAccountState', () => ({
  useAccountState: () => ({ linked: state.linked }),
}));
vi.mock('./useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => state.navigate,
}));
vi.mock('../helpers/managed/signOut', () => ({
  isIdentityBackedUp: state.backedUp,
}));
vi.mock('../components/SaveWork/saveWorkDialogState', () => ({
  openSaveWorkDialog: state.openSaveWork,
}));

const signOut = vi.fn(async () => undefined);

function Screen() {
  const { guard, dialog } = useSignOutGuard();

  return (
    <>
      <button onClick={() => void guard(signOut, { forget: true })}>
        leave
      </button>
      {dialog}
    </>
  );
}

async function leave() {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DialogGlobalContextProvider>
        <Screen />
      </DialogGlobalContextProvider>
    </ThemeProvider>,
  );
  await act(async () => screen.getByText('leave').click());
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= () => undefined;
  HTMLDialogElement.prototype.close ??= () => undefined;
  window.history.replaceState(null, '', paths.appSettings);
  state.linked = false;
  state.backedUp.mockResolvedValue(false);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('signs out at once when the account keeps a backup of this identity', async () => {
  state.backedUp.mockResolvedValue(true);
  await leave();
  expect(state.backedUp).toHaveBeenCalledWith('did:ad:agent:me', {
    forget: true,
  });
  expect(signOut).toHaveBeenCalledOnce();
});

it('asks first when an account is signed in but holds no backup', async () => {
  state.linked = true;
  await leave();
  expect(signOut).not.toHaveBeenCalled();

  await act(async () => screen.getByText('Back up my secret first').click());
  expect(state.navigate).toHaveBeenCalledWith(paths.accountSettings);
  expect(state.openSaveWork).not.toHaveBeenCalled();
  expect(signOut).not.toHaveBeenCalled();
});

it('lets a guest register, or sign out anyway', async () => {
  await leave();
  await act(async () => screen.getByText('Save my work first').click());
  expect(state.openSaveWork).toHaveBeenCalledOnce();
  expect(signOut).not.toHaveBeenCalled();

  await act(async () => screen.getByText('leave').click());
  await act(async () => screen.getByText('Sign out anyway').click());
  expect(signOut).toHaveBeenCalledOnce();
});
