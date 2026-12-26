// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearManagedAccountBinding,
  writeManagedAccountBinding,
} from '@helpers/managed/binding';
import {
  logoutManagedSession,
  noteManagedSessionChanged,
} from '@helpers/managed/session';
import { rememberManagedPortalUrl } from '@helpers/managed/api';
import { useAccountState } from './useAccountState';

const ME = 'did:ad:agent:me';
const agent = { current: { subject: ME } as { subject: string } | undefined };
const fetchMock = vi.fn();

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useCurrentAgent: () => [agent.current],
}));

const answer = (status: number, body?: unknown) =>
  fetchMock.mockImplementation(
    async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      }),
  );
const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });

const show = () => renderHook(() => useAccountState()).result;

beforeEach(() => {
  localStorage.clear();
  clearManagedAccountBinding();
  agent.current = { subject: ME };
  vi.stubGlobal('fetch', fetchMock);
  answer(204);
  // Coming back to the page drops what was read from the service before.
  window.dispatchEvent(new Event('focus'));
  noteManagedSessionChanged();
  fetchMock.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

it('knows no account without an account service, and asks nobody', async () => {
  const state = show();
  await settle();
  expect(state.current).toEqual({
    status: 'none',
    linked: false,
    adopted: false,
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('follows an account service that becomes known later, for every reader', async () => {
  answer(200, { email: 'acct_1', address: 'ann@example.com' });
  const [sidebar, sync] = [show(), show()];
  await settle();
  act(() => rememberManagedPortalUrl('https://portal.example'));
  await settle();
  expect(sidebar.current).toMatchObject({
    status: 'signed-in',
    linked: true,
    // A session alone does not say the account has this identity.
    adopted: false,
    address: 'ann@example.com',
  });
  expect(sync.current).toEqual(sidebar.current);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it('never calls a known account without a session signed in', async () => {
  writeManagedAccountBinding('ann@example.com', ME);
  const state = show();
  // Until the service has answered it is neither.
  expect(state.current).toMatchObject({
    status: 'checking',
    address: 'ann@example.com',
  });
  await settle();
  expect(state.current).toEqual({
    status: 'needs-sign-in',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
  });

  // Signing in lands here without a reload, and so does signing out.
  answer(200, { email: 'ann@example.com' });
  act(noteManagedSessionChanged);
  await settle();
  expect(state.current.status).toBe('signed-in');

  answer(204);
  await act(() => logoutManagedSession());
  await settle();
  expect(state.current.status).toBe('needs-sign-in');
  act(clearManagedAccountBinding);
  expect(state.current).toEqual({
    status: 'none',
    linked: false,
    adopted: false,
  });
});

it('does not read a service that gives no answer as signed out', async () => {
  writeManagedAccountBinding('ann@example.com', ME);
  fetchMock.mockRejectedValue(new TypeError('offline'));
  const state = show();
  await settle();
  expect(state.current).toEqual({
    status: 'unreachable',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
  });

  // It is asked again when the connection is back.
  answer(200, { email: 'ann@example.com' });
  act(() => void window.dispatchEvent(new Event('online')));
  await settle();
  expect(state.current.status).toBe('signed-in');

  answer(500);
  act(() => void window.dispatchEvent(new Event('focus')));
  await settle();
  expect(state.current.status).toBe('unreachable');
});

it('does not take the account of another identity for the one in use', async () => {
  writeManagedAccountBinding('bob@example.com', 'did:ad:agent:bob');
  const state = show();
  await settle();
  expect(state.current).toEqual({
    status: 'none',
    linked: false,
    adopted: false,
  });
});

it('never shows an acct_ id as the address', async () => {
  writeManagedAccountBinding('acct_1', ME);
  const state = show();
  await settle();
  expect(state.current).toEqual({
    status: 'needs-sign-in',
    linked: true,
    adopted: true,
  });
});

it('knows a linked device, and follows what another tab does', async () => {
  const state = show();
  await settle();
  act(() => {
    localStorage.setItem('atomic-managed-device-token', 'tok');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });
  await settle();
  expect(state.current).toEqual({
    status: 'needs-sign-in',
    linked: true,
    adopted: false,
  });
});
