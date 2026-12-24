// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { Agent } from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../styling';
import { UnlockBackupForm } from './UnlockBackupForm';

afterEach(cleanup);

it('explains why automatic unlock failed before asking for the secret', () => {
  render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <UnlockBackupForm
        methods={['secret']}
        busy={false}
        reason='The network is offline'
        onUnlock={vi.fn()}
      />
    </ThemeProvider>,
  );

  const reason = screen.getByRole('alert');
  const input = screen.getByLabelText('Agent secret');
  expect(reason.textContent).toBe('The network is offline');
  expect(
    reason.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('takes a saved secret from a password manager, but waits for Continue', async () => {
  const { privateKey } = await Agent.generateKeyPair();
  const secret = Agent.buildSecret(privateKey, 'atomic:agent:someone');
  const onUnlock = vi.fn();
  const { container } = render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <UnlockBackupForm methods={['secret']} busy={false} onUnlock={onUnlock} />
    </ThemeProvider>,
  );

  const field = screen.getByLabelText<HTMLInputElement>('Agent secret');
  expect(field.autocomplete).toBe('current-password');
  expect(
    container.querySelector('form input[autocomplete="username"]'),
  ).toBeTruthy();

  fireEvent.input(field, { target: { value: secret } });
  expect(onUnlock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Continue'));
  expect(onUnlock).toHaveBeenCalledWith('secret', secret);
});

it('signs in the moment a typed secret is complete', async () => {
  const { privateKey } = await Agent.generateKeyPair();
  const secret = Agent.buildSecret(privateKey, 'atomic:agent:someone');
  const onUnlock = vi.fn();
  render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <UnlockBackupForm methods={['secret']} busy={false} onUnlock={onUnlock} />
    </ThemeProvider>,
  );

  fireEvent.input(screen.getByLabelText('Agent secret'), {
    target: { value: secret },
    inputType: 'insertText',
  });
  expect(onUnlock).toHaveBeenCalledWith('secret', secret);
});
