// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';

const state = vi.hoisted(() => ({
  openExternal: vi.fn(),
  openSaveWorkDialog: vi.fn(),
}));
vi.mock('../../helpers/openExternal', () => ({
  openExternal: state.openExternal,
}));
vi.mock('../../helpers/tauri', () => ({ isRunningInTauri: () => false }));
vi.mock('../SaveWork/saveWorkDialogState', () => ({
  openSaveWorkDialog: state.openSaveWorkDialog,
}));
import type { AccountState } from '../../hooks/useAccountState';
import { SyncProviderAccount } from './SyncProviderAccount';

const PORTAL = 'https://portal.example';
beforeEach(() => {
  state.openExternal.mockReset();
  state.openSaveWorkDialog.mockReset();
});
afterEach(cleanup);

async function show(
  account: AccountState = { status: 'none', linked: false, adopted: false },
) {
  await act(async () => {
    render(
      <ThemeProvider theme={buildTheme(false, '#336699', false)}>
        <SyncProviderAccount
          portalUrl={PORTAL}
          account={account}
          emailRecoveryOn={false}
        />
      </ThemeProvider>,
    );
  });
}

it('opens the regular sign-in dialog, not a form inside the card', async () => {
  await show();
  expect(screen.queryByRole('link', { name: 'Sign in →' })).toBeNull();
  await act(async () => {
    screen.getByRole('button', { name: 'Sign in →' }).click();
  });
  expect(state.openSaveWorkDialog).toHaveBeenCalledWith('sign-in');
  expect(screen.queryByLabelText('Email')).toBeNull();
  expect(state.openExternal).not.toHaveBeenCalled();
});

it('opens account management when signed in', async () => {
  await show({
    status: 'signed-in',
    linked: true,
    adopted: true,
    address: 'test@example.org',
    account: { email: 'test@example.org' },
  });
  expect(screen.getByTestId('provider-account').textContent).toBe(
    'test@example.org',
  );
  const link = screen.getByRole('link', { name: 'Manage account →' });
  expect(link.getAttribute('href')).toBe(`${PORTAL}/dashboard`);
  await act(async () => {
    link.click();
  });
  expect(state.openExternal).toHaveBeenCalledWith(`${PORTAL}/dashboard`);
  expect(screen.queryByRole('button', { name: 'Sign in →' })).toBeNull();
});

it('says that a known account needs signing in again, never that it is signed in', async () => {
  await show({
    status: 'needs-sign-in',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
  });
  expect(screen.getByTestId('provider-account').textContent).toBe(
    'ann@example.com · Not signed in',
  );
  expect(screen.queryByTestId('provider-portal-link')).toBeNull();
  await act(async () => {
    screen.getByRole('button', { name: 'Sign in again →' }).click();
  });
  expect(state.openSaveWorkDialog).toHaveBeenCalledWith('sign-in');
});

it.each(['checking', 'unreachable'] as const)(
  'claims nothing about being signed in or out while %s',
  async status => {
    await show({
      status,
      linked: true,
      adopted: true,
      address: 'ann@example.com',
    });
    const text = screen.getByTestId('provider-account').textContent;
    expect(text).not.toContain('Not signed in');
    expect(text).toMatch(status === 'checking' ? /Checking/ : /not be reached/);
    expect(screen.queryByRole('button')).toBeNull();
  },
);
