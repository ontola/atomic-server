// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeedbackButton } from './FeedbackButton';

const mocks = vi.hoisted(() => ({
  submitFeedback: vi.fn(),
  hasManagedSession: vi.fn(),
  getManagedAccountOrNull: vi.fn(),
  reportingEnabled: true,
}));

vi.mock('../../helpers/sentry', () => ({
  isErrorReportingEnabled: () => mocks.reportingEnabled,
}));
vi.mock('../../helpers/feedback', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/feedback')>()),
  submitFeedback: mocks.submitFeedback,
  errorFeedbackMessage: (e: Error) => e.message,
}));
vi.mock('../../helpers/managed/session', () => ({
  hasManagedSession: mocks.hasManagedSession,
  getManagedAccountOrNull: mocks.getManagedAccountOrNull,
  accountAddress: (a: { email: string; address?: string }) =>
    a.address ?? a.email,
}));
vi.mock('../Dialog', () => ({
  useDialog: () => [{}, () => undefined, () => undefined],
  Dialog: ({ children }: React.PropsWithChildren) => (
    <div role='dialog'>{children}</div>
  ),
  DialogTitle: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DialogContent: ({ children }: React.PropsWithChildren) => (
    <div>{children}</div>
  ),
  DialogActions: ({ children }: React.PropsWithChildren) => (
    <div>{children}</div>
  ),
}));
vi.mock('@tomic/ui/components/Row', () => ({
  Column: ({
    as: As = 'div',
    ...props
  }: React.HTMLAttributes<HTMLElement> & { as?: React.ElementType }) => (
    <As {...props} />
  ),
}));
vi.mock('@tomic/ui/components/Button', () => ({
  Button: ({
    subtle: _subtle,
    loading: _loading,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    subtle?: boolean;
    loading?: string;
  }) => <button {...props} />,
}));
vi.mock('@tomic/ui/components/forms/InputStyles', () => ({
  InputStyled: 'input',
  InputWrapper: 'div',
  TextAreaStyled: 'textarea',
}));

beforeEach(() => {
  mocks.reportingEnabled = true;
  mocks.submitFeedback.mockReset().mockResolvedValue(undefined);
  mocks.hasManagedSession.mockReset().mockResolvedValue(false);
  mocks.getManagedAccountOrNull.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

function openForm() {
  const view = render(<FeedbackButton />);
  fireEvent.click(view.getByRole('button', { name: 'Feedback' }));

  return {
    view,
    message: view.getByRole('textbox', { name: 'Feedback' }),
    email: view.getByRole('textbox', { name: /Email for a reply/ }),
  };
}

it('prefills the signed-in account address, and it stays editable', async () => {
  mocks.hasManagedSession.mockResolvedValue(true);
  mocks.getManagedAccountOrNull.mockResolvedValue({
    email: 'acct_1',
    address: 'joep@example.com',
  });
  const { email } = openForm();
  await waitFor(() =>
    expect(email).toHaveProperty('value', 'joep@example.com'),
  );
  fireEvent.change(email, { target: { value: 'other@example.com' } });
  expect(email).toHaveProperty('value', 'other@example.com');
});

it('asks the account service nothing without a session', async () => {
  const { email } = openForm();
  await waitFor(() => expect(mocks.hasManagedSession).toHaveBeenCalled());
  expect(mocks.getManagedAccountOrNull).not.toHaveBeenCalled();
  expect(email).toHaveProperty('value', '');
});

it('sends on Cmd or Ctrl+Enter in the message, not on a plain Enter', async () => {
  const { message } = openForm();
  fireEvent.change(message, { target: { value: 'It broke' } });
  fireEvent.keyDown(message, { key: 'Enter' });
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
  fireEvent.keyDown(message, { key: 'Enter', ctrlKey: true });
  await waitFor(() =>
    expect(mocks.submitFeedback).toHaveBeenCalledWith(
      'It broke',
      '',
      'sidebar',
    ),
  );
});

it('sends on Cmd+Enter in the message', async () => {
  const { message } = openForm();
  fireEvent.change(message, { target: { value: 'Again' } });
  fireEvent.keyDown(message, { key: 'Enter', metaKey: true });
  await waitFor(() => expect(mocks.submitFeedback).toHaveBeenCalled());
});

it('sends when the form is submitted from the email field', async () => {
  const { message, email } = openForm();
  fireEvent.change(message, { target: { value: 'Hello' } });
  fireEvent.change(email, { target: { value: 'me@example.com' } });
  fireEvent.submit(email.closest('form')!);
  await waitFor(() =>
    expect(mocks.submitFeedback).toHaveBeenCalledWith(
      'Hello',
      'me@example.com',
      'sidebar',
    ),
  );
});

it('does not send an empty message', () => {
  const { email } = openForm();
  fireEvent.submit(email.closest('form')!);
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
});

it('renders nothing when this install cannot send feedback', () => {
  mocks.reportingEnabled = false;
  const view = render(<FeedbackButton />);
  expect(view.queryByRole('button')).toBeNull();
  expect(view.queryByRole('dialog')).toBeNull();
});

it('offers to email the text when sending fails', async () => {
  mocks.submitFeedback.mockRejectedValue(new Error('blocked'));
  const { view, message } = openForm();
  fireEvent.change(message, { target: { value: 'It broke & more' } });
  fireEvent.keyDown(message, { key: 'Enter', ctrlKey: true });
  const link = await view.findByRole('link', { name: /info@ontola\.io/ });
  const href = link.getAttribute('href')!;
  expect(href.startsWith('mailto:info@ontola.io?')).toBe(true);
  const params = new URLSearchParams(href.slice(href.indexOf('?') + 1));
  expect(params.get('subject')).toBe('Send feedback');
  expect(params.get('body')).toBe('It broke & more');
  // The text stays in the form for another try.
  expect(message).toHaveProperty('value', 'It broke & more');
});
