// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { GuestSignOutConfirm } from './GuestSignOutConfirm';

afterEach(cleanup);

function setup(hasAccount = false) {
  const handlers = {
    onSaveFirst: vi.fn(),
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
  };
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <GuestSignOutConfirm hasAccount={hasAccount} {...handlers} />
    </ThemeProvider>,
  );

  return handlers;
}

it('warns that the key exists only on this device and signs out only on explicit confirm', () => {
  const h = setup();
  expect(screen.getByTestId('guest-sign-out-warning').textContent).toContain(
    'only on this device',
  );

  fireEvent.click(screen.getByText('Cancel'));
  fireEvent.click(screen.getByText('Save my work first'));
  expect(h.onCancel).toHaveBeenCalledOnce();
  expect(h.onSaveFirst).toHaveBeenCalledOnce();
  expect(h.onConfirm).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('Sign out anyway'));
  expect(h.onConfirm).toHaveBeenCalledOnce();
});

it('does not tell someone with an account that the key is only here', () => {
  const h = setup(true);
  const warning = screen.getByTestId('guest-sign-out-warning').textContent;
  expect(warning).toContain('cannot find a backup of your secret');
  expect(warning).not.toContain('only on this device');

  fireEvent.click(screen.getByText('Back up my secret first'));
  expect(h.onSaveFirst).toHaveBeenCalledOnce();
});
