// @vitest-environment jsdom
// @wc-ignore-file
import { render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { expect, it, vi } from 'vitest';
import { buildTheme } from '../styling';
import { UnlockBackupForm } from './UnlockBackupForm';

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
