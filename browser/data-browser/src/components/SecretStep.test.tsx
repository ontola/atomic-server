// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  act,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../styling';
import { Agent } from '@tomic/react';
import { secretUsername } from '../helpers/offerSecretToPasswordManager';
import { SecretStep } from './NewIdentitySection';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('says what to do with the secret, and continues only once it is copied', async () => {
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  const onCopy = vi.fn();
  const onConfirm = vi.fn();

  const step = (secretBackedUp: boolean) => (
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <SecretStep
        secret='the-whole-secret'
        secretBackedUp={secretBackedUp}
        onCopy={onCopy}
        onDownloadBackup={() => undefined}
        onConfirm={onConfirm}
        verifySecret={false}
      />
    </ThemeProvider>
  );
  const { rerender } = render(step(false));

  expect(
    screen.getByText('Copy this and save it in your password manager.'),
  ).toBeTruthy();
  expect(screen.queryByText("Yes, I've stored it safely")).toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByText('Copy secret'));
  });
  expect(writeText).toHaveBeenCalledWith('the-whole-secret');
  expect(onCopy).toHaveBeenCalledOnce();

  rerender(step(true));
  fireEvent.click(screen.getByText("Yes, I've stored it safely"));
  expect(onConfirm).toHaveBeenCalledOnce();
});

function renderStep(name?: string) {
  const onCopy = vi.fn();
  const view = render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <SecretStep
        secret='the-whole-secret'
        name={name}
        secretBackedUp={false}
        onCopy={onCopy}
        onDownloadBackup={() => undefined}
        onConfirm={() => undefined}
        verifySecret={false}
      />
    </ThemeProvider>,
  );

  return { ...view, onCopy };
}

it('offers the whole secret to the password manager, without claiming it was saved', async () => {
  const store = vi.fn(async () => undefined);
  vi.stubGlobal('navigator', { ...navigator, credentials: { store } });
  vi.stubGlobal(
    'PasswordCredential',
    class {
      constructor(data: object) {
        Object.assign(this, data);
      }
    },
  );
  const { container, onCopy } = renderStep('Ann');

  const field = (kind: string) =>
    container.querySelector<HTMLInputElement>(
      `form input[autocomplete="${kind}"]`,
    )?.value;
  expect(field('username')).toBe('Ann');
  expect(field('new-password')).toBe('the-whole-secret');

  await act(async () => {
    fireEvent.click(screen.getByText('Save in password manager'));
  });
  expect(store).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'Ann', password: 'the-whole-secret' }),
  );
  expect(onCopy).not.toHaveBeenCalled();
  expect(screen.getByText(/Did your password manager not ask/)).toBeTruthy();
  expect(screen.getByText(/Have you saved your secret/)).toBeTruthy();
});

it('falls back to copying where the browser has no password API', async () => {
  vi.stubGlobal('PasswordCredential', undefined);
  renderStep();

  await act(async () => {
    fireEvent.click(screen.getByText('Save in password manager'));
  });
  expect(screen.getByText(/Did your password manager not ask/)).toBeTruthy();
  expect(screen.getByText('Copy secret')).toBeTruthy();
});

it('files two accounts with the same name under different usernames', () => {
  const secret = (id: string) => Agent.buildSecret('key', `atomic:agent:${id}`);

  expect(secretUsername('Ann', secret('aaaaaaaa'))).not.toBe(
    secretUsername('Ann', secret('bbbbbbbb')),
  );
});
